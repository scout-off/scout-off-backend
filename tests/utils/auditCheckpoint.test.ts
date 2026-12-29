import { createHash } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import config from '../../src/config';
import { DbTxHandle } from '../../src/db/driver';
import {
  AuditCheckpoint,
  checkpointArchivePath,
  latestAuditCheckpoint,
  signCheckpoint,
  verifyCheckpointArchive,
} from '../../src/utils/auditCheckpoint';

const KEY = 'ab'.repeat(32);

const content = (): Omit<AuditCheckpoint, 'signature'> => ({
  last_id: 7,
  last_hash: 'a'.repeat(64),
  previous_hash: 'b'.repeat(64),
  archive_file: 'audit-0007.json',
  archive_sha256: 'c'.repeat(64),
  created_at: '2026-01-01T00:00:00.000Z',
});

const signed = (): AuditCheckpoint => {
  const body = content();
  return { ...body, signature: signCheckpoint(body) };
};

/** Fake transaction handle: only `get` is stubbed, no real database involved. */
const fakeTx = (row: unknown): DbTxHandle =>
  ({
    get: jest.fn().mockResolvedValue(row),
  }) as unknown as DbTxHandle;

describe('auditCheckpoint', () => {
  const original = { ...config.retention };

  beforeEach(() => {
    Object.assign(config.retention, { ...original, checkpointKey: KEY });
  });

  afterEach(() => {
    Object.assign(config.retention, original);
  });

  describe('signCheckpoint', () => {
    it('produces a deterministic hex HMAC over the canonical checkpoint', () => {
      const body = content();
      const signature = signCheckpoint(body);
      expect(signature).toMatch(/^[a-f0-9]{64}$/);
      expect(signature).toBe(signCheckpoint({ ...body }));
      // Key order must not matter: canonicalJSON sorts keys.
      const reordered = Object.fromEntries(Object.entries(body).reverse()) as typeof body;
      expect(signCheckpoint(reordered)).toBe(signature);
    });

    it('changes when any field changes', () => {
      expect(signCheckpoint({ ...content(), last_id: 8 })).not.toBe(signCheckpoint(content()));
    });

    it('throws when the signing key is missing', () => {
      Object.assign(config.retention, { ...original, checkpointKey: '' });
      expect(() => signCheckpoint(content())).toThrow('Missing retention checkpoint signing key');
    });
  });

  describe('latestAuditCheckpoint', () => {
    it('returns undefined when there is no checkpoint row', async () => {
      await expect(latestAuditCheckpoint(fakeTx(undefined))).resolves.toBeUndefined();
    });

    it('returns the row when the signature is valid', async () => {
      const row = signed();
      const tx = fakeTx({ ...row, last_id: '7' });
      await expect(latestAuditCheckpoint(tx)).resolves.toEqual(row);
      expect(tx.get).toHaveBeenCalledWith(
        'SELECT * FROM audit_checkpoints ORDER BY last_id DESC LIMIT 1',
      );
    });

    it('rejects a non-numeric or non-positive checkpoint id', async () => {
      await expect(latestAuditCheckpoint(fakeTx({ ...signed(), last_id: 'abc' }))).rejects.toThrow(
        'Invalid audit checkpoint id',
      );
      await expect(latestAuditCheckpoint(fakeTx({ ...signed(), last_id: 0 }))).rejects.toThrow(
        'Invalid audit checkpoint id',
      );
    });

    it('rejects a malformed signature', async () => {
      await expect(
        latestAuditCheckpoint(fakeTx({ ...signed(), signature: 'not-hex' })),
      ).rejects.toThrow('Invalid audit checkpoint signature');
    });

    it('rejects a tampered checkpoint (signature mismatch)', async () => {
      const row = { ...signed(), last_hash: 'd'.repeat(64) };
      await expect(latestAuditCheckpoint(fakeTx(row))).rejects.toThrow(
        'Invalid audit checkpoint signature',
      );
    });

    it('fails closed when the signing key is missing', async () => {
      const row = signed();
      Object.assign(config.retention, { ...original, checkpointKey: '' });
      await expect(latestAuditCheckpoint(fakeTx(row))).rejects.toThrow(
        'Missing retention checkpoint signing key',
      );
    });
  });

  describe('checkpointArchivePath', () => {
    it('joins the archive directory with a valid filename', () => {
      expect(checkpointArchivePath('audit-0007.json')).toBe(
        path.join(config.retention.archiveDir, 'audit-0007.json'),
      );
    });

    it('rejects path traversal and unexpected names', () => {
      expect(() => checkpointArchivePath('../audit-0007.json')).toThrow(
        'Invalid checkpoint archive filename',
      );
      expect(() => checkpointArchivePath('sub/audit-0007.json')).toThrow(
        'Invalid checkpoint archive filename',
      );
      expect(() => checkpointArchivePath('audit-0007.txt')).toThrow(
        'Invalid checkpoint archive filename',
      );
      expect(() => checkpointArchivePath('other.json')).toThrow(
        'Invalid checkpoint archive filename',
      );
    });
  });

  describe('verifyCheckpointArchive', () => {
    let archiveDir: string;

    beforeEach(async () => {
      archiveDir = await mkdtemp(path.join(os.tmpdir(), 'scout-checkpoint-'));
      Object.assign(config.retention, { ...original, checkpointKey: KEY, archiveDir });
    });

    afterEach(async () => {
      await rm(archiveDir, { recursive: true, force: true });
    });

    it('resolves when the archive digest matches', async () => {
      const data = Buffer.from('archived audit rows');
      await writeFile(path.join(archiveDir, 'audit-0007.json'), data);
      const checkpoint = {
        ...signed(),
        archive_sha256: createHash('sha256').update(data).digest('hex'),
      };
      await expect(verifyCheckpointArchive(checkpoint)).resolves.toBeUndefined();
    });

    it('throws when the archive digest does not match', async () => {
      await writeFile(path.join(archiveDir, 'audit-0007.json'), 'tampered');
      await expect(verifyCheckpointArchive(signed())).rejects.toThrow(
        'Audit checkpoint archive is missing or corrupt',
      );
    });

    it('throws when the archive file is missing', async () => {
      await expect(verifyCheckpointArchive(signed())).rejects.toThrow();
    });

    it('throws when the archive filename is invalid', async () => {
      await expect(
        verifyCheckpointArchive({ ...signed(), archive_file: '../audit-0007.json' }),
      ).rejects.toThrow('Invalid checkpoint archive filename');
    });
  });
});
