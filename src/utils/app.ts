import express from "express";
import dotenv from "dotenv";
import cookieParser from "cookie-parser";
import cors from "cors";
import homeRoutes from "../routes/home.routes";
import appRouter from "../routes";
import userRoutes from "../routes/user.routes";
import propertyRoutes from "../routes/property.routes";
import propertyReviewRoutes from "../routes/propertyReview.routes";
import paymentsRouter from "../routes/payment.routes";
import requestLogger from "../middlewares/logger";
import settingsRoutes from "../routes/userSettings.routes";
import landmarkRouter from "../routes/landmark.routes";
import notificationRoutes, { trackedLinkRoutes } from "../routes/notification.routes";
import internalRoutes from "../routes/internal.routes";
import alertsRoutes from "../routes/alerts.routes";
import { postcodeRouter } from "../postcode";
import adminRoutes from "../routes/admin.routes";

dotenv.config();

if (!process.env.CORS_ORIGIN_URL) {
  throw new Error("CORS_ORIGIN_URL is not set");
}

const normalize = (u: string) => u.replace(/\/$/, "");

// The Android and iOS apps (Capacitor) load the bundled web app from these
// origins, so they are always allowed alongside CORS_ORIGIN_URL.
export const MOBILE_APP_ORIGINS = ["https://localhost", "capacitor://localhost"];

const allowedOrigins = [
  ...process.env.CORS_ORIGIN_URL!.split(",").map(o => normalize(o.trim())),
  ...MOBILE_APP_ORIGINS,
];

const app = express();

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
// Scheduler endpoints are called server-to-server and protected by JOBS_SECRET,
// so they sit before CORS (a browser Origin header must not be able to break them).
app.use("/api/v1/internal", internalRoutes);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(normalize(origin))) {
      return cb(null, true);
    }
    return cb(new Error(`CORS blocked: ${origin}`));
  },
  credentials: true
}));
app.use(cookieParser());
app.use(requestLogger);

app.use("/api/v1", appRouter);
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/settings", settingsRoutes); 
app.use('/api/v1/payments', paymentsRouter);
app.use("/api/v1/property", propertyRoutes);
app.use("/api/v1/property-review", propertyReviewRoutes);
app.use("/api/v1/landmarks", landmarkRouter);
app.use("/api/v1/notifications", notificationRoutes);
app.use("/api/v1/n", trackedLinkRoutes);
app.use("/api/v1/alerts", alertsRoutes);
app.use("/api/v1/postcode", postcodeRouter);
app.use("/api/v1/admin", adminRoutes);
app.use("/", homeRoutes);

export default app
