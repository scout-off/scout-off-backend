/**
 * Repository: encrypted scout player notes (v1 and v2 multi-note).
 *
 * Moved verbatim out of the 3,500-line `src/db/index.ts` barrel (#1535);
 * behaviour is unchanged. `src/db/index.ts` re-exports every symbol below.
 *
 * Driver status: fully on `getDriver()` (async) — works on both SQLite and PostgreSQL.
 */
import { getDriver, timedQueryAsync } from '../query';
import { decryptField, encryptField } from '../../utils/fieldCipher';

// ─── Scout player notes helpers (#488) ───────────────────────────────────────

export interface ScoutPlayerNoteRow {
  id: number;
  scout_wallet: string;
  player_id: string;
  note_text: string;
  updated_at: number;
}

/**
 * Create or update a private note for a scout on a specific player.
 * Uses upsert semantics: calling twice for the same (scout_wallet, player_id)
 * pair overwrites the note rather than creating a duplicate row.
 */
function encryptScoutNoteContent(plaintext: string): string {
  return encryptField(plaintext, { purpose: 'notes' });
}

function decryptScoutNoteContent(stored: string): string {
  return decryptField(stored, { purpose: 'notes' });
}

function mapScoutPlayerNoteRow(row: ScoutPlayerNoteRow): ScoutPlayerNoteRow {
  return { ...row, note_text: decryptScoutNoteContent(row.note_text) };
}

function mapScoutPlayerNoteV2Row(row: ScoutPlayerNoteV2Row): ScoutPlayerNoteV2Row {
  return { ...row, content: decryptScoutNoteContent(row.content) };
}

export async function upsertScoutNote(p: {
  scout_wallet: string;
  player_id: string;
  note_text: string;
  updated_at: number;
}): Promise<void> {
  const sql = `
    INSERT INTO scout_player_notes (scout_wallet, player_id, note_text, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(scout_wallet, player_id) DO UPDATE SET
      note_text  = excluded.note_text,
      updated_at = CASE
        WHEN excluded.updated_at > scout_player_notes.updated_at THEN excluded.updated_at
        ELSE scout_player_notes.updated_at + 1
      END
  `;
  const encryptedNote = encryptScoutNoteContent(p.note_text);
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [p.scout_wallet, p.player_id, encryptedNote, p.updated_at]),
  );
}

/**
 * Fetch only the timestamp metadata of a v1 scout note (no plaintext decryption).
 */
export async function getScoutNoteMetadata(
  scoutWallet: string,
  playerId: string,
): Promise<{ updated_at: number } | null> {
  const sql =
    'SELECT updated_at FROM scout_player_notes WHERE scout_wallet = ? AND player_id = ? LIMIT 1';
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ updated_at: number }>(sql, [scoutWallet, playerId]);
    return row ?? null;
  });
}

/**
 * Atomically update a v1 scout note conditioned on `expected_updated_at`
 * (optimistic concurrency via ETag / If-Match, #2072).
 *
 * Uses a single SQL statement with `WHERE ... AND updated_at = ?` so concurrent
 * writers never silently overwrite each other. When `updated_at` matches the
 * same Unix second as the current row, it monotonically increments by 1 so the
 * resulting ETag strictly advances on every write.
 */
export async function updateScoutNoteConditional(p: {
  scout_wallet: string;
  player_id: string;
  note_text: string;
  updated_at: number;
  expected_updated_at: number | '*';
}): Promise<{ status: 'updated'; updated_at: number } | { status: 'conflict' }> {
  const encryptedNote = encryptScoutNoteContent(p.note_text);

  if (p.expected_updated_at === '*') {
    const sql = `
      UPDATE scout_player_notes
      SET note_text = ?,
          updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at + 1 END
      WHERE scout_wallet = ? AND player_id = ?
      RETURNING updated_at
    `;
    return timedQueryAsync(sql, async () => {
      const row = await getDriver().get<{ updated_at: number }>(sql, [
        encryptedNote,
        p.updated_at,
        p.updated_at,
        p.scout_wallet,
        p.player_id,
      ]);
      return row ? { status: 'updated', updated_at: row.updated_at } : { status: 'conflict' };
    });
  }

  const sql = `
    UPDATE scout_player_notes
    SET note_text = ?,
        updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at + 1 END
    WHERE scout_wallet = ? AND player_id = ? AND updated_at = ?
    RETURNING updated_at
  `;
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ updated_at: number }>(sql, [
      encryptedNote,
      p.updated_at,
      p.updated_at,
      p.scout_wallet,
      p.player_id,
      p.expected_updated_at,
    ]);
    return row ? { status: 'updated', updated_at: row.updated_at } : { status: 'conflict' };
  });
}

/**
 * Retrieve a single private note by scout wallet + player id.
 * Returns null when no note exists.
 */
export async function getScoutNote(
  scoutWallet: string,
  playerId: string,
): Promise<ScoutPlayerNoteRow | null> {
  const sql = 'SELECT * FROM scout_player_notes WHERE scout_wallet = ? AND player_id = ? LIMIT 1';
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<ScoutPlayerNoteRow>(sql, [scoutWallet, playerId]);
    return row ? mapScoutPlayerNoteRow(row) : null;
  });
}

/**
 * List all private notes authored by a scout, ordered newest-first.
 */
export async function getScoutNotes(scoutWallet: string): Promise<ScoutPlayerNoteRow[]> {
  const sql = 'SELECT * FROM scout_player_notes WHERE scout_wallet = ? ORDER BY updated_at DESC';
  return timedQueryAsync(sql, async () => {
    const rows = await getDriver().all<ScoutPlayerNoteRow>(sql, [scoutWallet]);
    return rows.map(mapScoutPlayerNoteRow);
  });
}

// ─── Scout player notes v2 helpers (multi-note CRUD) ─────────────────────────

export interface ScoutPlayerNoteV2Row {
  id: number;
  scout_wallet: string;
  player_id: string;
  content: string;
  created_at: number;
  updated_at: number;
}

/**
 * Insert a new private note for a scout on a specific player.
 * Returns the new row id.
 */
export async function insertScoutPlayerNote(p: {
  scout_wallet: string;
  player_id: string;
  content: string;
  created_at: number;
  updated_at: number;
}): Promise<number> {
  const sql = `
    INSERT INTO scout_player_notes_v2 (scout_wallet, player_id, content, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    RETURNING id
  `;
  const encryptedContent = encryptScoutNoteContent(p.content);
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [
      p.scout_wallet,
      p.player_id,
      encryptedContent,
      p.created_at,
      p.updated_at,
    ]);
    return info.lastId;
  });
}

/**
 * List all notes for a scout-player pair, ordered newest-first.
 */
export async function getScoutPlayerNotes(
  scoutWallet: string,
  playerId: string,
): Promise<ScoutPlayerNoteV2Row[]> {
  const sql = `
    SELECT * FROM scout_player_notes_v2
    WHERE scout_wallet = ? AND player_id = ?
    ORDER BY created_at DESC
  `;
  return timedQueryAsync(sql, async () => {
    const rows = await getDriver().all<ScoutPlayerNoteV2Row>(sql, [scoutWallet, playerId]);
    return rows.map(mapScoutPlayerNoteV2Row);
  });
}

/**
 * Fetch only the id and updated_at metadata of a v2 scout note (no plaintext
 * decryption). Used to compute ETags and distinguish 404 vs 412 after a failed
 * conditional mutation.
 */
export async function getScoutPlayerNoteMetadata(
  id: number,
  scoutWallet: string,
): Promise<{ id: number; updated_at: number } | null> {
  const sql =
    'SELECT id, updated_at FROM scout_player_notes_v2 WHERE id = ? AND scout_wallet = ? LIMIT 1';
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ id: number; updated_at: number }>(sql, [id, scoutWallet]);
    return row ?? null;
  });
}

/**
 * Update the content of a note identified by id and scout_wallet.
 * Scoping the update to scout_wallet prevents cross-scout tampering.
 * Returns true when a row was updated, false when not found.
 */
export async function updateScoutPlayerNote(p: {
  id: number;
  scout_wallet: string;
  content: string;
  updated_at: number;
}): Promise<boolean> {
  const sql = `
    UPDATE scout_player_notes_v2
    SET content = ?,
        updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at + 1 END
    WHERE id = ? AND scout_wallet = ?
  `;
  const encryptedContent = encryptScoutNoteContent(p.content);
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [
      encryptedContent,
      p.updated_at,
      p.updated_at,
      p.id,
      p.scout_wallet,
    ]);
    return info.changes > 0;
  });
}

/**
 * Atomically update a v2 scout note conditioned on `expected_updated_at`
 * (optimistic concurrency via ETag / If-Match, #2072).
 *
 * Uses a single conditional `UPDATE ... WHERE id = ? AND scout_wallet = ? AND updated_at = ?`
 * statement rather than read-then-write so concurrent updates cannot clobber each other.
 */
export async function updateScoutPlayerNoteConditional(p: {
  id: number;
  scout_wallet: string;
  content: string;
  updated_at: number;
  expected_updated_at: number | '*';
}): Promise<
  { status: 'updated'; updated_at: number } | { status: 'not_found' } | { status: 'conflict' }
> {
  const encryptedContent = encryptScoutNoteContent(p.content);

  if (p.expected_updated_at === '*') {
    const sql = `
      UPDATE scout_player_notes_v2
      SET content = ?,
          updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at + 1 END
      WHERE id = ? AND scout_wallet = ?
      RETURNING updated_at
    `;
    return timedQueryAsync(sql, async () => {
      const row = await getDriver().get<{ updated_at: number }>(sql, [
        encryptedContent,
        p.updated_at,
        p.updated_at,
        p.id,
        p.scout_wallet,
      ]);
      return row ? { status: 'updated', updated_at: row.updated_at } : { status: 'not_found' };
    });
  }

  const sql = `
    UPDATE scout_player_notes_v2
    SET content = ?,
        updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at + 1 END
    WHERE id = ? AND scout_wallet = ? AND updated_at = ?
    RETURNING updated_at
  `;
  return timedQueryAsync(sql, async () => {
    const row = await getDriver().get<{ updated_at: number }>(sql, [
      encryptedContent,
      p.updated_at,
      p.updated_at,
      p.id,
      p.scout_wallet,
      p.expected_updated_at,
    ]);
    if (row) {
      return { status: 'updated', updated_at: row.updated_at };
    }
    const exists = await getDriver().get<{ id: number }>(
      'SELECT id FROM scout_player_notes_v2 WHERE id = ? AND scout_wallet = ? LIMIT 1',
      [p.id, p.scout_wallet],
    );
    return exists ? { status: 'conflict' } : { status: 'not_found' };
  });
}

/**
 * Delete a note by id, scoped to the owning scout wallet.
 * Returns true when a row was deleted, false when not found.
 */
export async function deleteScoutPlayerNote(id: number, scoutWallet: string): Promise<boolean> {
  const sql = `
    DELETE FROM scout_player_notes_v2
    WHERE id = ? AND scout_wallet = ?
  `;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [id, scoutWallet]);
    return info.changes > 0;
  });
}

/**
 * Atomically delete a v2 scout note conditioned on `expectedUpdatedAt`
 * (optimistic concurrency via ETag / If-Match, #2072).
 */
export async function deleteScoutPlayerNoteConditional(
  id: number,
  scoutWallet: string,
  expectedUpdatedAt: number | '*',
): Promise<'deleted' | 'not_found' | 'conflict'> {
  if (expectedUpdatedAt === '*') {
    const removed = await deleteScoutPlayerNote(id, scoutWallet);
    return removed ? 'deleted' : 'not_found';
  }

  const sql = `
    DELETE FROM scout_player_notes_v2
    WHERE id = ? AND scout_wallet = ? AND updated_at = ?
  `;
  return timedQueryAsync(sql, async () => {
    const info = await getDriver().run(sql, [id, scoutWallet, expectedUpdatedAt]);
    if (info.changes > 0) return 'deleted';
    const exists = await getDriver().get<{ id: number }>(
      'SELECT id FROM scout_player_notes_v2 WHERE id = ? AND scout_wallet = ? LIMIT 1',
      [id, scoutWallet],
    );
    return exists ? 'conflict' : 'not_found';
  });
}
