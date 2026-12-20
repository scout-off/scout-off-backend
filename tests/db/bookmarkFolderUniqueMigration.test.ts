import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Keypair } from '@stellar/stellar-sdk';
import app from '../../src/app';
import { ErrorCode } from '../../src/utils/errorCodes';

const DB_DIR = path.join(__dirname, '../../db');
const SQLITE_MIGRATION_008 = path.join(DB_DIR, '008_scout_bookmarks.sql');
const SQLITE_MIGRATION_041 = path.join(DB_DIR, '041_bookmark_folder_unique_names.sql');
const PG_MIGRATION_041 = path.join(DB_DIR, '041_bookmark_folder_unique_names_postgres.sql');

const SECRET = process.env.JWT_SECRET ?? 'test-secret';

function makeScoutToken(wallet: string): string {
  return jwt.sign({ sub: wallet, role: 'scout' }, SECRET, { expiresIn: '1h' });
}

describe('Migration 041: case-insensitive unique bookmark folder names (#2073)', () => {
  it('deduplicates existing case-insensitive folder names deterministically by (created_at, id) and enforces unique index on SQLite', () => {
    const db = new Database(':memory:');
    db.exec(fs.readFileSync(SQLITE_MIGRATION_008, 'utf-8'));

    const insert = db.prepare(
      'INSERT INTO scout_bookmark_folders (scout_wallet, name, created_at) VALUES (?, ?, ?)',
    );
    // Scout A has three case-insensitive duplicates across timestamps & same-timestamp tie-break
    insert.run('GSCOUTA', 'Strikers', 100);
    insert.run('GSCOUTA', 'strikers', 200);
    insert.run('GSCOUTA', 'STRIKERS', 200);
    // Scout A also has a folder with leading/trailing spaces
    insert.run('GSCOUTA', '  Defenders  ', 150);
    // Scout B can keep its own 'Strikers' untouched
    insert.run('GSCOUTB', 'Strikers', 120);

    db.exec(fs.readFileSync(SQLITE_MIGRATION_041, 'utf-8'));

    const rowsA = db
      .prepare(
        'SELECT id, name, created_at FROM scout_bookmark_folders WHERE scout_wallet = ? ORDER BY id ASC',
      )
      .all('GSCOUTA') as Array<{ id: number; name: string; created_at: number }>;

    expect(rowsA.map((r) => r.name)).toEqual([
      'Strikers',
      'strikers (2)',
      'STRIKERS (3)',
      'Defenders',
    ]);

    const rowsB = db
      .prepare('SELECT name FROM scout_bookmark_folders WHERE scout_wallet = ?')
      .all('GSCOUTB') as Array<{ name: string }>;
    expect(rowsB.map((r) => r.name)).toEqual(['Strikers']);

    // Case-insensitive duplicate insert must now be rejected by the unique index
    expect(() => insert.run('GSCOUTA', 'sTrIkErS', 300)).toThrow(/UNIQUE/i);
    // Different scout with same name is still allowed
    expect(() => insert.run('GSCOUTC', 'strikers', 300)).not.toThrow();

    db.close();
  });

  it('ships the matching PostgreSQL migration twin with functional index and ASCII limitation note', () => {
    const sqliteSql = fs.readFileSync(SQLITE_MIGRATION_041, 'utf-8');
    const pgSql = fs.readFileSync(PG_MIGRATION_041, 'utf-8');

    expect(sqliteSql).toMatch(/ASCII/i);
    expect(pgSql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmark_folders_scout_name_ci');
    expect(pgSql).toContain('ON scout_bookmark_folders (scout_wallet, lower(name))');
    expect(pgSql).toContain('ROW_NUMBER() OVER');
  });
});

describe('Bookmark folder endpoints — case-insensitive uniqueness & trimming (#2073)', () => {
  const wallet = Keypair.random().publicKey();
  const token = makeScoutToken(wallet);

  it('trims names, rejects case-insensitive duplicate create and rename with 409 CONFLICT, and allows self case-change', async () => {
    // 1. Create with surrounding whitespace -> stored trimmed
    const create1 = await request(app)
      .post(`/api/scouts/${wallet}/bookmark-folders`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '  Strikers  ' });

    expect(create1.status).toBe(201);
    expect(create1.body.data.name).toBe('Strikers');
    const strikersId = create1.body.data.id as number;

    // 2. Duplicate create differing only by case -> 409 CONFLICT
    const dupCreate = await request(app)
      .post(`/api/scouts/${wallet}/bookmark-folders`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'strikers' });

    expect(dupCreate.status).toBe(409);
    expect(dupCreate.body).toMatchObject({
      success: false,
      code: ErrorCode.CONFLICT,
    });

    // 3. Create a second distinct folder
    const create2 = await request(app)
      .post(`/api/scouts/${wallet}/bookmark-folders`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Midfielders' });
    expect(create2.status).toBe(201);
    const midfieldersId = create2.body.data.id as number;

    // 4. Rename second folder into a case-insensitive collision -> 409 CONFLICT
    const dupRename = await request(app)
      .patch(`/api/scouts/${wallet}/bookmark-folders/${midfieldersId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '  STRIKERS ' });

    expect(dupRename.status).toBe(409);
    expect(dupRename.body).toMatchObject({
      success: false,
      code: ErrorCode.CONFLICT,
    });

    // 5. Renaming a folder to change only its own casing succeeds
    const selfRename = await request(app)
      .patch(`/api/scouts/${wallet}/bookmark-folders/${strikersId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: '  STRIKERS  ' });

    expect(selfRename.status).toBe(200);
    expect(selfRename.body.data.name).toBe('STRIKERS');
  });
});
