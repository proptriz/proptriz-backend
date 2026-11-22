// src/routes/alerts.routes.ts
// Saved searches. Every route needs a signed-in user, and a person can only
// see and change their own searches (the user always comes from the session).
import { Router } from 'express';
import { verifyToken } from '../middlewares/verifyToken';
import * as controller from '../controllers/savedSearchController';

const alertsRoutes = Router();

// GET /alerts/searches — my saved searches, newest first, plus my own limit (`limit`)
alertsRoutes.get('/searches', verifyToken, controller.listSearches);

// GET /alerts/searches/preview — how many live listings match, before saving
// Query: same fields as POST (listed_for, category, min_price, max_price, keywords, postcode, place_*)
alertsRoutes.get('/searches/preview', verifyToken, controller.previewSearch);

// POST /alerts/searches — save a search
// Body: { name?, listed_for?: "rent"|"sale", category?, min_price?, max_price?, keywords?: string[],
//         postcode? | place_country? + place_region? + place_subregion? + place_area?,
//         location_label?, frequency?: "instant"|"daily" }
alertsRoutes.post('/searches', verifyToken, controller.createSearch);

// PATCH /alerts/searches/:id — rename, change frequency, pause (active:false) or change the criteria
alertsRoutes.patch('/searches/:id', verifyToken, controller.updateSearch);

// DELETE /alerts/searches/:id
alertsRoutes.delete('/searches/:id', verifyToken, controller.deleteSearch);

// POST /alerts/interest — "Want more? Tell us". Body: { feature: "more_saved_searches" }.
// One row per person and feature; repeating it is harmless (200 instead of 201).
alertsRoutes.post('/interest', verifyToken, controller.registerFeatureInterest);

export default alertsRoutes;
