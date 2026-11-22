import { Request, Response } from 'express';
import logger from '../config/loggingConfig';
import * as searches from '../services/savedSearch.service';

/** Turns a service error into a response; unknown errors become a plain 500. */
function sendError(res: Response, err: any, what: string) {
  const status = typeof err?.status === 'number' ? err.status : 500;
  if (status === 500) logger.error(`Error ${what}:`, err);
  return res.status(status).json({ success: false, message: status === 500 ? `Failed ${what}` : err.message });
}

const userId = (req: Request) => String(req.currentUser!._id);

export async function listSearches(req: Request, res: Response) {
  try {
    const items = await searches.listSavedSearches(userId(req));
    return res.status(200).json({ success: true, searches: items, limit: searches.MAX_SAVED_SEARCHES });
  } catch (err) {
    return sendError(res, err, 'loading saved searches');
  }
}

export async function createSearch(req: Request, res: Response) {
  try {
    const created = await searches.createSavedSearch(userId(req), req.body ?? {});
    return res.status(201).json({ success: true, search: created });
  } catch (err) {
    return sendError(res, err, 'saving the search');
  }
}

export async function updateSearch(req: Request, res: Response) {
  try {
    const updated = await searches.updateSavedSearch(userId(req), req.params.id, req.body ?? {});
    return res.status(200).json({ success: true, search: updated });
  } catch (err) {
    return sendError(res, err, 'updating the search');
  }
}

export async function deleteSearch(req: Request, res: Response) {
  try {
    await searches.deleteSavedSearch(userId(req), req.params.id);
    return res.status(200).json({ success: true });
  } catch (err) {
    return sendError(res, err, 'deleting the search');
  }
}

/** GET /alerts/searches/preview?listed_for=rent&category=house&... : how many live listings match now. */
export async function previewSearch(req: Request, res: Response) {
  try {
    const result = await searches.previewMatchCount(req.query as searches.SavedSearchInput);
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return sendError(res, err, 'counting matches');
  }
}
