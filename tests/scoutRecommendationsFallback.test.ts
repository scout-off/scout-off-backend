import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import os from 'os';

// The controller and repository modules are imported dynamically after we
// point the DB layer at a temporary database file.
let dbPath: string;
let tmpDir: string;

async function loadModules() {
  // Reset module registry so each test file gets a fresh DB connection.
  const { vi } = await import('vitest');
  vi.resetModules();
  const controller = await import('../src/controllers/scoutRecommendationsController');
  const playersRepo = await import('../src/db/repositories/players');
  const db = await import('../src/db/connection');
  return { controller, playersRepo, db };
}

function seedPlayers(db: Database.Database, count: number) {
  const insert = db.prepare(
    `INSERT INTO players (name, progress_level, created_at, is_active)
     VALUES (?, ?, ?, ?)`
  );

  const baseTime = new Date('2024-01-01T00:00:00.000Z').getTime();

  // Seed `count` active players with varying tiers and creation times.
  // Tier cycles 1..10 so we get a mix; creation time increases with index so
  // the oldest players are the lowest-index (and generally lowest-tier) ones.
  for (let i = 0; i < count; i++) {
    const tier = (i % 10) + 1;
    const createdAt = new Date(baseTime + i * 60_000).toISOString();
    insert.run(`Active Player ${i}`, tier, createdAt, 1);
  }

  // Seed deactivated players with the highest possible tier so that if the
  // is_active filter is missing they would show up at the top.
  for (let i = 0; i < 3; i++) {
    const createdAt = new Date(baseTime + (count + i) * 60_000).toISOString();
    insert.run(`Inactive Player ${i}`, 99, createdAt, 0);
  }
}

describe('scout recommendations fallback for new scouts', () => {
  let db: Database.Database;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-rec-fallback-'));
    dbPath = path.join(tmpDir, 'test.db');
    process.env.DATABASE_PATH = dbPath;

    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS players (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        progress_level INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS scout_recommendations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scout_id INTEGER NOT NULL,
        player_id INTEGER NOT NULL,
        score REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
    seedPlayers(db, 30);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.DATABASE_PATH;
  });

  it('returns highest-tier players first (not the oldest) for a new scout', async () => {
    const { controller } = await loadModules();

    const result = await controller.getScoutRecommendations({
      scoutId: 9999, // brand new scout with no history
      pageSize: 20,
    });

    expect(result.players.length).toBe(20);

    // Every returned player must be active.
    for (const p of result.players) {
      expect(p.is_active).toBe(1);
      expect(p.progress_level).toBeLessThan(99);
    }

    // Ordered by progress_level DESC, then created_at DESC.
    for (let i = 1; i < result.players.length; i++) {
      const prev = result.players[i - 1];
      const curr = result.players[i];
      if (prev.progress_level === curr.progress_level) {
        expect(prev.created_at >= curr.created_at).toBe(true);
      } else {
        expect(prev.progress_level).toBeGreaterThan(curr.progress_level);
      }
    }

    // The top player must be from the highest tier present (tier 10), not the
    // oldest player (which would be tier 1).
    expect(result.players[0].progress_level).toBe(10);
  });

  it('honours pageSize and returns a nextCursor', async () => {
    const { controller } = await loadModules();

    const result = await controller.getScoutRecommendations({
      scoutId: 9999,
      pageSize: 10,
    });

    expect(result.players.length).toBe(10);
    expect(result.nextCursor).toBeTruthy();
  });

  it('pages through all 30 active players without duplicates', async () => {
    const { controller } = await loadModules();

    const seenIds = new Set<number>();
    let cursor: string | undefined = undefined;
    let pages = 0;

    // Page through with pageSize=10; should take 3 pages for 30 players.
    while (pages < 10) {
      const result = await controller.getScoutRecommendations({
        scoutId: 9999,
        pageSize: 10,
        cursor,
      });

      for (const p of result.players) {
        expect(seenIds.has(p.id)).toBe(false);
        seenIds.add(p.id);
      }

      pages++;
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }

    expect(seenIds.size).toBe(30);
    expect(pages).toBe(3);
  });

  it('never returns deactivated players', async () => {
    const { controller } = await loadModules();

    const seenIds = new Set<number>();
    let cursor: string | undefined = undefined;

    for (let i = 0; i < 10; i++) {
      const result = await controller.getScoutRecommendations({
        scoutId: 9999,
        pageSize: 10,
        cursor,
      });

      for (const p of result.players) {
        expect(p.is_active).toBe(1);
        expect(p.progress_level).not.toBe(99);
        seenIds.add(p.id);
      }

      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }

    expect(seenIds.size).toBe(30);
  });
});