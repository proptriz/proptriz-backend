// src/routes/alerts.routes.ts
// Saved searches. Every route needs a signed-in user, and a person can only
// see and change their own searches (the user always comes from the session).
import { Router } from 'express';
import { verifyToken } from '../middlewares/verifyToken';
import * as controller from '../controllers/savedSearchController';
import { rateLimit } from '../middlewares/rateLimit';

const alertsRoutes = Router();

// A pin is resolved with a reverse geocode and, in Nigeria, a (paid) NIPOST lookup,
// so requests that carry one are limited per person, like the postcode router.
const carriesPin = (req: { query: Record<string, unknown>; body?: Record<string, unknown> }) =>
  ['pin_lat', 'pin_lng'].some((k) => req.query?.[k] !== undefined || req.body?.[k] !== undefined);
const pinLimit = rateLimit(20, 60_000, carriesPin as any);

// GET /alerts/searches — my saved searches, newest first, plus my own limit (`limit`)
alertsRoutes.get('/searches', verifyToken, controller.listSearches);

// GET /alerts/searches/preview — how many live listings match, before saving
// Query: same fields as POST (listed_for, category, min_price, max_price, keywords, postcode, place_*, pin_*)
// With a pin, the response also has location: { label, tier } (what it would be saved as).
alertsRoutes.get('/searches/preview', verifyToken, pinLimit, controller.previewSearch);

// POST /alerts/searches — save a search
// Body: { name?, listed_for?: "rent"|"sale", category?, min_price?, max_price?, keywords?: string[],
//         postcode? | place_country? + place_region? + place_subregion? + place_area? | pin_lat + pin_lng + pin_tier?,
//         location_label?, frequency?: "instant"|"daily" }
// One location style per request. A pin is saved as the area it falls in (pin_tier:
// area | district (default) | subregion | region); the coordinates are never stored.
// 422 when the pin cannot be placed.
alertsRoutes.post('/searches', verifyToken, pinLimit, controller.createSearch);

// PATCH /alerts/searches/:id — rename, change frequency, pause (active:false) or change the criteria
alertsRoutes.patch('/searches/:id', verifyToken, pinLimit, controller.updateSearch);

// DELETE /alerts/searches/:id
alertsRoutes.delete('/searches/:id', verifyToken, controller.deleteSearch);

// POST /alerts/interest — "Want more? Tell us". Body: { feature: "more_saved_searches" }.
// One row per person and feature; repeating it is harmless (200 instead of 201).
alertsRoutes.post('/interest', verifyToken, controller.registerFeatureInterest);

export default alertsRoutes;
