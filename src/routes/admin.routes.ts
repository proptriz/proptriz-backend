// src/routes/admin.routes.ts
// Admin dashboard API. Every route needs a signed-in user whose role is "admin".
import { Router } from "express";
import { requireAdmin, verifyToken } from "../middlewares/verifyToken";
import * as admin from "../controllers/adminController";
import { rateLimit } from "../middlewares/rateLimit";

const adminRoutes = Router();

adminRoutes.use(verifyToken, requireAdmin);

/**
 * @swagger
 * tags:
 *   - name: Admin
 *     description: Admin dashboard (role "admin" only)
 */

// ── Stats (read only) ────────────────────────────────────────────────────────
adminRoutes.get("/stats/overview", admin.getOverview);
adminRoutes.get("/stats/timeseries", admin.getTimeseries);        // ?metric=users|logins|properties|reviews|contacts|alerts&days=30
adminRoutes.get("/stats/breakdowns", admin.getBreakdowns);
adminRoutes.get("/stats/leaderboards", admin.getLeaderboards);    // ?limit=10
adminRoutes.get("/stats/notifications", admin.getNotificationStats); // ?days=30
adminRoutes.get("/system", admin.getSystemHealth);
// Ops alerts (WP9): each rule's state, and muting one for 24 h (audited ops.mute).
adminRoutes.get("/ops", admin.getOpsState);
adminRoutes.post("/ops/:ruleKey/mute", admin.muteOpsRule);
adminRoutes.get("/stats/alerts-pipeline", admin.getAlertsPipeline);    // ?days=7|30 &country=&region=&subregion=&area=
// Geography filter (Country > State/Region > LGA/Subregion > District/area). Overview, time series
// (properties, contacts), breakdowns, properties and users accept ?country=&region=&subregion=&area=.
adminRoutes.get("/geo/options", admin.getGeoOptions);             // ?country=&region=&subregion= -> next level with counts

// ── Users ────────────────────────────────────────────────────────────────────
adminRoutes.get("/users", admin.listUsers);                       // ?q=&role=&status=&sort=last_login&page=&limit=
adminRoutes.get("/users/:id", admin.getUser);
adminRoutes.patch("/users/:id/role", admin.setUserRole);          // { role: "admin" | "user" }
adminRoutes.post("/users/:id/suspend", admin.suspendUser);        // { reason, hideListings? }
adminRoutes.post("/users/:id/unsuspend", admin.unsuspendUser);
adminRoutes.post("/users/:id/notify", admin.notifyUser);          // { title, body, path? }

// ── Properties ───────────────────────────────────────────────────────────────
adminRoutes.get("/properties", admin.listProperties);             // ?q=&status=&category=&listed_for=&country=&user=&stale=true
adminRoutes.patch("/properties/:id/status", admin.setPropertyStatus); // { status }
adminRoutes.delete("/properties/:id", admin.deleteProperty);      // { reason? }
adminRoutes.post("/properties/expire-stale", admin.expireStale);

// ── Review queue (possible duplicates; postcode/mismatch/price flags later) ──
// Postcode review (Nigerian listings): live reasons, recheck from the pin, override by hand.
adminRoutes.get("/postcode/review", admin.postcodeReviewList);            // ?reason=unverified|low_confidence|not_found|never_checked&region=&subregion=&district=&q=&page=
adminRoutes.get("/postcode/recheck-budget", admin.postcodeRecheckBudget);
adminRoutes.post("/properties/postcode/recheck", rateLimit(10), admin.postcodeRecheckMany); // { ids: [...] } up to 25
adminRoutes.post("/properties/:id/postcode/recheck", rateLimit(30), admin.postcodeRecheck);
adminRoutes.patch("/properties/:id/postcode", admin.postcodeOverride);    // { code }
adminRoutes.get("/stats/supply-gaps", admin.supplyGaps);
adminRoutes.get("/listing-flags", admin.listFlags);                 // ?kind=duplicate&status=open&page=
adminRoutes.post("/listing-flags/:id/hide", admin.hideDuplicate);   // { reason? } hides the newer listing
adminRoutes.post("/listing-flags/:id/keep", admin.keepDuplicate);   // { note? } keeps both, never flagged again
adminRoutes.post("/listing-flags/:id/dismiss", admin.dismissFlag);  // { note? } non-duplicate kinds

// ── Reviews & landmarks ─────────────────────────────────────────────────────
adminRoutes.get("/reviews", admin.listReviews);                   // ?q=&maxRating=&property=&sender=
adminRoutes.delete("/reviews/:id", admin.deleteReview);           // { reason? }
adminRoutes.get("/landmarks", admin.listLandmarks);               // ?q=&category=
adminRoutes.delete("/landmarks/:id", admin.deleteLandmark);

// ── Notifications, jobs, audit ──────────────────────────────────────────────
adminRoutes.post("/notifications/broadcast", admin.broadcast);    // { title, body, path?, serviceMessage?, confirm? }
// Custom alerts to chosen users (WP6). Body for both:
// { sendId, recipients: { userIds?, names?, segment? }, class: announcement|system,
//   channels: [inbox, push?, email?], message: { en: {title, body}, fr?, sw? }, path?, confirmCount? }
adminRoutes.post("/notifications/preview", admin.previewSend);
adminRoutes.post("/notifications/send", admin.sendNotification);
adminRoutes.get("/notifications/sends", admin.listSends);          // ?page=&limit=
adminRoutes.get("/notifications/sends/:sendId", admin.sendReport);
adminRoutes.post("/jobs/tick", admin.runAllDueNow);                // "Run all due now"
adminRoutes.post("/jobs/:name/run", admin.runJobNow);
adminRoutes.get("/audit", admin.listAudit);                       // ?action=&target_type=&target_id=

export default adminRoutes;
