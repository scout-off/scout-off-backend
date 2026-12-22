import { Request, Response } from 'express';
import { pool } from '../db';
import { getEventsCount } from '../services/eventService';

/**
 * Admin stats metrics (served from `admin_stats_daily` rollups):
 * - active_players: players with is_active = 1 (excludes deactivated/anonymized)
 * - total_registered_players: all player rows ever registered
 * - players_deactivated: players with is_active = 0
 * - milestones_approved: approved milestone events
 * - active_subscriptions: currently active scout subscriptions
 * - contact_unlocks: contact unlock events
 * - events_ingested: total events ingested
 */
export type AdminStatMetric =
  | 'active_players'
  | 'total_registered_players'
  | 'players_deactivated'
  | 'milestones_approved'
  | 'active_subscriptions'
  | 'contact_unlocks'
  | 'events_ingested';

const METRICS: AdminStatMetric[] = [
  'active_players',
  'total_registered_players',
  'players_deactivated',
  'milestones_approved',
  'active_subscriptions',
  'contact_unlocks',
  'events_ingested',
];

interface RollupRow {
  metric: AdminStatMetric;
  dimension: string;
  value: string;
}

function parseWindowDays(window?: string): number {
  const parsed = Number(window);
  if (!Number.isFinite(parsed) || parsed <= 0) return 30;
  return Math.min(Math.floor(parsed), 3650);
}

async function readRollups(days: number): Promise<RollupRow[]> {
  const { rows } = await pool.query<RollupRow>(
    `SELECT metric, dimension, SUM(value)::text AS value
       FROM admin_stats_daily
      WHERE day >= CURRENT_DATE - ($1::int - 1)
      GROUP BY metric, dimension`,
    [days],
  );
  return rows;
}

function toMetricMap(rows: RollupRow[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (const metric of METRICS) map[metric] = 0;
  for (const row of rows) {
    if (row.dimension !== 'total') continue;
    map[row.metric] = Number(row.value) || 0;
  }
  return map;
}

function toRegionBreakdown(rows: RollupRow[]): Record<string, number> {
  const regions: Record<string, number> = {};
  for (const row of rows) {
    if (row.metric !== 'active_players' || row.dimension === 'total') continue;
    regions[row.dimension] = Number(row.value) || 0;
  }
  return regions;
}

export async function getStats(req: Request, res: Response): Promise<void> {
  try {
    const windowDays = parseWindowDays(req.query.window as string | undefined);
    const rows = await readRollups(windowDays);
    const metrics = toMetricMap(rows);
    const regions = toRegionBreakdown(rows);

    res.json({
      windowDays,
      activePlayers: metrics.active_players,
      totalRegisteredPlayers: metrics.total_registered_players,
      playersDeactivated: metrics.players_deactivated,
      milestonesApproved: metrics.milestones_approved,
      activeSubscriptions: metrics.active_subscriptions,
      contactUnlocks: metrics.contact_unlocks,
      eventsIngested: metrics.events_ingested,
      regions,
      // Legacy fields retained for response-shape stability.
      playerRegistered: metrics.total_registered_players,
      milestoneApproved: metrics.milestones_approved,
      scoutSubscribed: metrics.active_subscriptions,
      totalEvents: metrics.events_ingested,
    });
  } catch (err) {
    // Fallback to raw event counts only if rollups are unavailable.
    try {
      const [playerRegistered, milestoneApproved, scoutSubscribed, totalEvents] =
        await Promise.all([
          getEventsCount('player_registered'),
          getEventsCount('milestone_approved'),
          getEventsCount('scout_subscribed'),
          getEventsCount(),
        ]);
      res.json({
        playerRegistered,
        milestoneApproved,
        scoutSubscribed,
        totalEvents,
      });
    } catch (fallbackErr) {
      res.status(500).json({ error: 'Failed to load admin stats' });
    }
  }
}
