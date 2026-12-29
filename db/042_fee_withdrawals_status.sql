-- Migration 042: on-chain reconciliation status for fee_withdrawals.
--
-- `status` is 'pending' for a withdrawal recorded by this backend until the
-- matching on-chain `fees_withdrawn` event is indexed, then 'confirmed'.
-- `external` is 1 for withdrawals observed on-chain with no backend row.
-- Rows recorded before this migration were already confirmed on-chain.

ALTER TABLE fee_withdrawals ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed';
ALTER TABLE fee_withdrawals ADD COLUMN external INTEGER NOT NULL DEFAULT 0;
