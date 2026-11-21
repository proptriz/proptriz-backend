// Grant (or revoke) the admin role.
//   npm run make-admin -- <email | userId | pi-username>
//   npm run make-admin -- <email | userId | pi-username> --revoke
import dotenv from "dotenv";
import mongoose, { Types } from "mongoose";
import User from "../models/user";
import AuthIdentity from "../models/authIdentity";

dotenv.config();

async function main() {
  const [who, flag] = process.argv.slice(2);
  if (!who) {
    console.error("Usage: npm run make-admin -- <email | userId | pi-username> [--revoke]");
    process.exit(1);
  }
  const role = flag === "--revoke" ? "user" : "admin";

  await mongoose.connect(process.env.MONGODB_URI as string);

  let userId: Types.ObjectId | null = Types.ObjectId.isValid(who) ? new Types.ObjectId(who) : null;
  if (!userId) {
    const byEmail = await User.findOne({ primary_email: who.toLowerCase() }).select("_id").lean();
    const byIdentity = byEmail
      ? null
      : await AuthIdentity.findOne({ $or: [{ username: who }, { email: who.toLowerCase() }] }).select("user_id").lean();
    userId = (byEmail?._id ?? byIdentity?.user_id ?? null) as Types.ObjectId | null;
  }

  const user = userId ? await User.findByIdAndUpdate(userId, { $set: { role } }, { new: true }).lean() : null;
  if (!user) {
    console.error(`No user found for "${who}".`);
    process.exitCode = 1;
  } else {
    console.log(`${user.display_name} (${user._id}) is now role="${user.role}".`);
  }
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
