import { OAuth2Client } from "google-auth-library";

// GOOGLE_CLIENT_ID may list several OAuth client IDs, comma-separated: the web
// client ID first, then the iOS (and any other) client IDs. Native Google
// sign-in on iOS issues ID tokens for the iOS client ID; Android and the web
// use the web client ID.
export const googleClientIds = (process.env.GOOGLE_CLIENT_ID || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

const googleClient = new OAuth2Client(googleClientIds[0]);

export default googleClient;
