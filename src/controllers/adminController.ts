import { Request, Response } from "express";
import logger from "../config/loggingConfig";
import * as stats from "../services/admin/adminStats.service";
import * as admin from "../services/admin/admin.service";
import { AdminError } from "../services/admin/admin.service";
import { isKnownJob, JobLockedError, runDueJobs, runJob } from "../services/jobs.service";
import { IUser } from "../types";
import AppError from "../utils/errors";
import * as sends from "../services/admin/adminSend.service";
import * as flags from "../services/admin/listingFlags.service";
import * as postcodeReview from "../services/admin/postcodeReview.service";
import { getSupplyGaps } from "../services/admin/supplyGaps.service";
import { geoOptions, parseGeo } from "../services/admin/geo.service";
import * as ops from "../services/ops/opsWatch.service";
import * as pipeline from "../services/admin/alertsPipeline.service";
import { afterResponse } from "../utils/afterResponse";

type Handler = (req: Request, res: Response) => Promise<unknown>;

/** Wraps a handler: AdminError -> its status code, anything else -> 500. */
const handle = (label: string, fn: Handler) => async (req: Request, res: Response) => {
  try {
    const result = await fn(req, res);
    if (!res.headersSent) res.json(result);
  } catch (err: any) {
    if (err instanceof AdminError) return res.status(err.statusCode).json({ message: err.message });
    if (err instanceof AppError) {
      const e = err as AppError & { code?: string; details?: Record<string, unknown> };
      return res.status(e.statusCode).json({ message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.details ?? {}) });
    }
    logger.error(`[Admin] ${label} failed:`, err);
    return res.status(500).json({ message: `${label} failed` });
  }
};

const me = (req: Request) => req.currentUser as IUser;
const clampDays = (v: unknown, def = 30) => Math.min(365, Math.max(1, parseInt(String(v ?? def), 10) || def));

// ─── Stats ────────────────────────────────────────────────────────────────────

export const getOverview = handle("Overview", (req) => stats.getOverview(new Date(), parseGeo(req.query)));

export const getTimeseries = handle("Time series", async (req) => {
  const metric = String(req.query.metric ?? "users");
  if (!stats.SERIES_METRICS.includes(metric)) {
    throw new AdminError(`metric must be one of: ${stats.SERIES_METRICS.join(", ")}`);
  }
  return stats.getTimeseries(metric, clampDays(req.query.days), new Date(), parseGeo(req.query));
});

export const getBreakdowns = handle("Breakdowns", (req) => stats.getBreakdowns(parseGeo(req.query)));
/** GET /admin/geo/options?country=&region=&subregion= : the next level down, with listing counts. */
export const getGeoOptions = handle("Geography options", (req) => geoOptions(req.query));
export const getLeaderboards = handle("Leaderboards", (req) =>
  stats.getLeaderboards(Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? "10"), 10) || 10))));
export const getNotificationStats = handle("Alert stats", (req) => stats.getNotificationStats(clampDays(req.query.days)));
export const getSystemHealth = handle("System health", async (_req, res) => {
  // Fallback when the scheduler itself is down: loading this page runs the ops checks (at most every 15 min).
  afterResponse(res, "ops check from the System page", () => ops.maybeRunFromSystemPage());
  const [health, opsState] = await Promise.all([stats.getSystemHealth(), ops.listOpsState()]);
  return { ...health, ops: opsState };
});
export const getOpsState = handle("Ops state", () => ops.listOpsState());
export const muteOpsRule = handle("Mute rule", (req) => ops.muteRule(me(req), String(req.params.ruleKey)));
export const getAlertsPipeline = handle("Alerts pipeline", (req) =>
  pipeline.getAlertsPipeline(String(req.query.days) === "30" ? 30 : 7, new Date(), parseGeo(req.query)));

// ─── Users ────────────────────────────────────────────────────────────────────

export const listUsers = handle("List users", (req) => admin.listUsers(req.query));
export const getUser = handle("Get user", (req) => admin.getUserDetail(req.params.id));
export const setUserRole = handle("Change role", (req) => admin.setUserRole(me(req), req.params.id, req.body?.role));
export const suspendUser = handle("Suspend user", (req) =>
  admin.suspendUser(me(req), req.params.id, req.body?.reason, req.body?.hideListings));
export const unsuspendUser = handle("Unsuspend user", (req) => admin.unsuspendUser(me(req), req.params.id));
export const notifyUser = handle("Notify user", (req) => admin.notifyUser(me(req), req.params.id, req.body));

// ─── Properties ───────────────────────────────────────────────────────────────

export const listProperties = handle("List properties", (req) => admin.listProperties(req.query));
export const setPropertyStatus = handle("Change listing status", (req) =>
  admin.setPropertyStatus(me(req), req.params.id, req.body?.status));
export const deleteProperty = handle("Delete property", (req) =>
  admin.deleteProperty(me(req), req.params.id, req.body?.reason));
export const expireStale = handle("Expire stale listings", (req) => admin.expireStaleProperties(me(req)));

// ─── Reviews & landmarks ─────────────────────────────────────────────────────

export const listReviews = handle("List reviews", (req) => admin.listReviews(req.query));
export const deleteReview = handle("Delete review", (req) => admin.deleteReview(me(req), req.params.id, req.body?.reason));
export const listLandmarks = handle("List landmarks", (req) => admin.listLandmarks(req.query));
export const deleteLandmark = handle("Delete landmark", (req) => admin.deleteLandmark(me(req), req.params.id));

// ─── Notifications, jobs, audit ──────────────────────────────────────────────

export const broadcast = handle("Broadcast", (req) => admin.broadcast(me(req), req.body));
export const previewSend = handle("Preview recipients", (req) => sends.previewRecipients(me(req), req.body));
export const sendNotification = handle("Send", (req) => sends.sendToUsers(me(req), req.body));
export const listSends = handle("Send history", (req) => sends.listSends(req.query));
export const postcodeReviewList = handle("Postcode review", (req) => postcodeReview.listPostcodeReview(req.query));
export const postcodeRecheck = handle("Postcode recheck", (req) => postcodeReview.recheckPostcode(me(req), String(req.params.id)));
export const postcodeRecheckMany = handle("Postcode recheck", (req) => postcodeReview.recheckMany(me(req), req.body?.ids));
export const postcodeOverride = handle("Postcode override", (req) => postcodeReview.overridePostcode(me(req), String(req.params.id), req.body?.code));
export const postcodeRecheckBudget = handle("Recheck budget", (req) => postcodeReview.recheckBudget(me(req)));
export const supplyGaps = handle("Supply gaps", () => getSupplyGaps());
export const listFlags = handle("Review queue", (req) => flags.listFlags(req.query));
export const hideDuplicate = handle("Hide duplicate", (req) => flags.hideNewer(me(req), String(req.params.id), req.body));
export const keepDuplicate = handle("Keep both", (req) => flags.keepBoth(me(req), String(req.params.id), req.body));
export const dismissFlag = handle("Dismiss flag", (req) => flags.dismissFlag(me(req), String(req.params.id), req.body));
export const sendReport = handle("Delivery report", (req) => sends.sendReport(String(req.params.sendId)));

export const runJobNow = handle("Run job", async (req, res) => {
  const { name } = req.params;
  if (!isKnownJob(name)) throw new AdminError("Unknown job", 404);
  try {
    const result = await runJob(name);
    await admin.recordJobRun(me(req), name, "ok");
    return result;
  } catch (err) {
    if (err instanceof JobLockedError) {
      await admin.recordJobRun(me(req), name, "locked");
      throw new AdminError(`${name} is already running`, 409);
    }
    await admin.recordJobRun(me(req), name, "failed");
    logger.error(`[Admin] Job ${name} failed:`, err);
    res.status(500).json({ name, status: "failed" });
  }
});

/** "Run all due now": same as the scheduler's tick, audited as job.run (target "tick"). */
export const runAllDueNow = handle("Run due jobs", async (req) => {
  const summary = await runDueJobs();
  await admin.recordJobRun(me(req), "tick", summary.jobs.some((j) => j.status === "failed") ? "failed" : "ok", {
    jobs: summary.jobs.map((j) => ({ name: j.name, status: j.status })),
  });
  return summary;
});

export const listAudit = handle("Audit log", (req) => admin.listAudit(req.query));
