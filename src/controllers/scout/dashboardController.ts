import { Request, Response, NextFunction } from 'express';
import {
  getContactUnlocksByScout,
  countContactUnlocksByScout,
  getBookmarksByScout,
  countBookmarksByScout,
  getSavedSearchesByScout,
  countSavedSearchesByScout,
} from '../../db';
import { resolveSubscription } from '../../utils/subscription';
import { checkWalletOwnership } from '../../middleware/requireOwner';
import config from '../../config';

// ─── GET /api/scouts/:wallet/dashboard (#1141) ────────────────────────────────

/**
 * Bound applied to each section of the dashboard response.
 * Full lists are available via the dedicated paginated endpoints.
 * Configurable via SCOUT_DASHBOARD_SECTION_LIMIT (default 10).
 */
const getDashboardSectionLimit = (): number => config.scoutDashboardSectionLimit;

/**
 * GET /api/scouts/:wallet/dashboard
 *
 * Consolidated dashboard for a scout home screen. Returns four sections in a
 * single authenticated call — each bounded and independently linked to its
 * full paginated endpoint:
 *
 *   - subscription: current subscription status (same as GET /:wallet/subscription)
 *   - contacts:     first N unlocked contacts, with link to full list
 *   - bookmarks:    first N bookmarked players, with link to full list
 *   - savedSearches: first N saved searches, with link to full list
 *
 * Auth: own wallet or admin.
 * Each section is fetched via the existing per-resource service functions to
 * reuse query logic without duplication.
 */
export async function getScoutDashboard(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { wallet } = req.params as { wallet: string };

    // Ownership enforced by requireWalletOwner() at the route level; also
    // checked here so direct callers (unit tests) get the same protection.
    if (!checkWalletOwnership(req, res)) return;

    const sectionLimit = getDashboardSectionLimit();

    // ── 1. Subscription status (shared resolver, same as getSubscription) ────
    const subscriptionData = await resolveSubscription(wallet);

    // ── 2-4. Bounded sections, fetched concurrently ───────────────────────────
    const limit = sectionLimit;
    const [
      contactsRows,
      contactsTotal,
      bookmarksRows,
      bookmarksTotal,
      savedSearchesRows,
      savedSearchesTotal,
    ] = await Promise.all([
      getContactUnlocksByScout(wallet, { limit, offset: 0 }),
      countContactUnlocksByScout(wallet),
      getBookmarksByScout(wallet, { limit, offset: 0 }),
      countBookmarksByScout(wallet),
      getSavedSearchesByScout(wallet, { limit, offset: 0 }),
      countSavedSearchesByScout(wallet),
    ]);

    const contactsSlice = contactsRows.map((c) => ({
      playerId: c.player_id,
      unlockedAt: c.unlocked_at,
    }));

    const bookmarksSlice = bookmarksRows.map((b) => ({
      playerId: b.player_id,
      folderId: b.folder_id,
      note: b.note,
      bookmarkedAt: b.created_at,
    }));

    const savedSearchesSlice = savedSearchesRows.map((s) => ({
      id: s.id,
      name: s.name,
      filters: (() => {
        try {
          return JSON.parse(s.filters);
        } catch {
          return s.filters;
        }
      })(),
      createdAt: s.created_at,
    }));

    // ── Compose response ──────────────────────────────────────────────────────
    res.json({
      success: true,
      data: {
        wallet,
        subscription: subscriptionData,
        contacts: {
          items: contactsSlice,
          total: contactsTotal,
          hasMore: contactsTotal > limit,
          _links: { full: `/api/scouts/${wallet}/contacts` },
        },
        bookmarks: {
          items: bookmarksSlice,
          total: bookmarksTotal,
          hasMore: bookmarksTotal > limit,
          _links: { full: `/api/scouts/${wallet}/bookmarks` },
        },
        savedSearches: {
          items: savedSearchesSlice,
          total: savedSearchesTotal,
          hasMore: savedSearchesTotal > limit,
          _links: { full: `/api/scouts/${wallet}/saved-searches` },
        },
      },
    });
  } catch (err) {
    next(err);
  }
}
