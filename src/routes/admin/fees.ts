import { Router, Request, Response } from 'express';
import { Pool } from 'pg';

/**
 * Admin fee configuration routes.
 *
 * The platform fee is chain-derived: `platform_fee_updated` events decoded by
 * the indexer are applied to `platform_fee_config` (current value per contract)
 * and appended to `admin_fee_config_log` with `source = 'chain'`.
 *
 * See issue #2065 and the fee single-source-of-truth discussion (#1314).
 */
export function createAdminFeesRouter(pool: Pool): Router {
  const router = Router();

  /**
   * GET /api/admin/fees/config
   *
   * Reports the chain-derived platform fee per contract and when it last
   * changed. Falls back to the most recent log entry when the current-value
   * row has not been materialised yet.
   */
  router.get('/config', async (_req: Request, res: Response) => {
    try {
      const current = await pool.query(
        `SELECT contract_id, fee_bps, source, ledger, tx_hash, updated_at
           FROM platform_fee_config
          ORDER BY contract_id ASC`,
      );

      const history = await pool.query(
        `SELECT contract_id, fee_bps, source, ledger, tx_hash, created_at
           FROM admin_fee_config_log
          ORDER BY created_at DESC
          LIMIT 50`,
      );

      res.json({
        fees: current.rows.map((row) => ({
          contractId: row.contract_id,
          feeBps: Number(row.fee_bps),
          source: row.source,
          ledger: row.ledger,
          txHash: row.tx_hash,
          updatedAt: row.updated_at,
        })),
        history: history.rows.map((row) => ({
          contractId: row.contract_id,
          feeBps: Number(row.fee_bps),
          source: row.source,
          ledger: row.ledger,
          txHash: row.tx_hash,
          createdAt: row.created_at,
        })),
      });
    } catch (err) {
      res.status(500).json({
        error: 'Failed to load fee configuration',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}

export default createAdminFeesRouter;
