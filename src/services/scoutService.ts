/**
 * Scout-owned read models for the GraphQL layer, built on the same repositories
 * and recommendation builder as the REST endpoints.
 */
import {
  getBookmarksByScout,
  getBookmarkFoldersWithCounts as queryFoldersWithCounts,
  getSavedSearchesByScout,
} from '../db';
import { buildRecommendations } from '../controllers/scoutRecommendationsController';
import { MAX_PAGE_SIZE } from '../utils/pagination';
import { nowSeconds } from '../utils/time';

export async function getBookmarkedPlayersWithDetails(
  wallet: string,
  opts: { folderId?: string } = {},
) {
  if (opts.folderId === undefined) return getBookmarksByScout(wallet);
  const folderId = Number(opts.folderId);
  if (!Number.isInteger(folderId)) return [];
  return getBookmarksByScout(wallet, folderId);
}

export async function getBookmarkFoldersWithCounts(wallet: string) {
  const folders = await queryFoldersWithCounts(wallet);
  return folders.map(({ bookmark_count, ...folder }) => ({
    ...folder,
    bookmarkCount: bookmark_count,
  }));
}

export async function getSavedSearchesForScout(wallet: string) {
  return getSavedSearchesByScout(wallet);
}

export async function getRecommendationsForScout(wallet: string) {
  const { ranked } = await buildRecommendations(wallet, MAX_PAGE_SIZE);
  const createdAt = nowSeconds();
  return ranked.map((player) => ({
    id: player.player_id,
    scout_wallet: wallet,
    player_id: player.player_id,
    score: player._score,
    reason: null,
    created_at: createdAt,
  }));
}
