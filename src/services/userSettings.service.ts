
import mongoose from "mongoose";
import User from "../models/user";
import UserSettings, { UserSettingsType } from '../models/userSettings';
import logger from '../config/loggingConfig';
import AppError from '../utils/errors';
import { deleteFromCloudinary, markImagesAttached, uploadToCloudinary } from './misc/image.service';
import { IUser } from '../types';
import { UserTypeEnum } from '../models/enums/UserType';

export async function getUserSettings(userId: string): Promise<UserSettingsType | null> {
  try {
    if (!userId) {
      throw new AppError('User ID is required', 400);
    }

    const settings = await UserSettings.findOne({ user: userId }).lean();
    return settings as UserSettingsType | null;
  } catch (error) {
    logger.error('Error fetching user settings', { userId, error });
    throw error;
  }
}

export async function deleteUserSettings(userId: string): Promise<boolean> {
  try {
    if (!userId) {
      throw new AppError('User ID is required', 400);
    }

    const result = await UserSettings.deleteOne({ user: userId });
    return result.deletedCount > 0;
  } catch (error) {
    logger.error('Error deleting user settings', { userId, error });
    throw error;
  }
}

// export async function addOrUpdateUserSettings(
//   authUser: IUser,
//   settingsData: Partial<UserSettingsType>,
//   file?: Express.Multer.File
// ): Promise<UserSettingsType> {
//   try {
//     if (!settingsData || Object.keys(settingsData).length === 0) {
//       throw new AppError('No updates provided', 400);
//     }

//     if (file) {
//       // Fetch existing settings to get old image
//       const existingSettings = await UserSettings.findOne({ user: authUser._id });
      
//       // Delete old image if it exists
//       if (existingSettings?.image) {
//         await deleteFromCloudinary([existingSettings.image]);
//       }

//       // Upload new image
//       const url = await uploadToCloudinary(
//         file.buffer,
//         `propTriz/user`,
//         `${authUser.display_name}`
//       );
//       settingsData.image = url;
//     }

//     const settings = await UserSettings.findOneAndUpdate(
//       { user: authUser._id },
//       { $set: settingsData, updatedAt: new Date() },
//       { new: true, upsert: true, runValidators: true }
//     );

//     return settings;

//   } catch (error) {
//     logger.error('Error creating user settings', { authUser, error });
//     throw error;
//   }
// }

const REQUIRED_ONBOARDING_VERSION = 1;

interface UpdateUserSettingsInput {
  user_type?: string;
  brand?: string;
  email?: string;
  phone?: string;
  whatsapp?: string;
  social_handles?: Record<string, string>;
}

export async function addOrUpdateUserSettings(
  userId: string,
  payload: UpdateUserSettingsInput,
  file?: Express.Multer.File
) {
  let newImageUrl: string | null = null;
  let oldImageToDelete: string | null = null;

  try {
    const user = await User.findById(userId);
    if (!user) throw new AppError("User not found", 404);

    // 1️⃣ Upload image first (no DB lock held)
    if (file) {
      newImageUrl = await uploadToCloudinary(
        file.buffer,
        "propTriz/user",
        `${userId}-${Date.now()}`
      );
    }

    // 2️⃣ Fetch existing settings (lean for performance)
    const existingSettings = await UserSettings
      .findOne({ user: user._id })
      .lean();

    if (file && existingSettings?.image) {
      oldImageToDelete = existingSettings.image;
    }

    // 3️⃣ Compute final values safely

    const finalImage =
      newImageUrl ||
      existingSettings?.image ||
      user.avatar ||
      "";

    if (payload.user_type !== undefined && payload.user_type !== "" &&
        !(Object.values(UserTypeEnum) as string[]).includes(payload.user_type)) {
      throw new AppError("Unknown account type", 400);
    }

    const typedEmail = payload.email !== undefined && payload.email !== "";
    let finalEmail =
      payload.email !== undefined
        ? payload.email?.toLowerCase().trim() || null
        : existingSettings?.email || user.primary_email || null;

    // The contact email is unique across settings. When it was only defaulted from
    // the account (not typed), a clash with someone else's must not block saving:
    // leave it empty instead. A typed one that clashes is a 409 below.
    if (finalEmail && !typedEmail && finalEmail !== existingSettings?.email &&
        await UserSettings.exists({ email: finalEmail, user: { $ne: user._id } })) {
      finalEmail = null;
    }

    const finalBrand =
      payload.brand !== undefined
        ? payload.brand?.trim() || ""
        : existingSettings?.brand || user.display_name || "";

    const updateDoc: any = {
      image: finalImage,
      brand: finalBrand,
      email: finalEmail,
      updatedAt: new Date(),
    };

    if (payload.user_type)
      updateDoc.user_type = payload.user_type;

    if (payload.phone !== undefined)
      updateDoc.phone = payload.phone;

    if (payload.whatsapp !== undefined)
      updateDoc.whatsapp = payload.whatsapp;

    if (payload.social_handles !== undefined)
      updateDoc.social_handles = payload.social_handles;

    // 4️⃣ Atomic upsert
    const settings = await UserSettings.findOneAndUpdate(
      { user: user._id },
      { $set: updateDoc },
      {
        new: true,
        upsert: true,
        setDefaultsOnInsert: true,
        runValidators: true, // enum and max lengths apply to updates too
      }
    );

    // 5️⃣ Sync minimal user fields (avoid heavy writes)

    const userUpdate: any = {
      onboarding_completed: true,
      onboarding_version: REQUIRED_ONBOARDING_VERSION,
    };

    if (!user.avatar && finalImage) {
      userUpdate.avatar = finalImage;
    }

    // Only fill the account email when there is none: the contact email on the
    // profile must not replace the registered one. primary_email is unique, and
    // the settings are already saved, so a clash here is skipped, not an error.
    if (finalEmail && !user.primary_email) {
      const taken = await User.exists({ primary_email: finalEmail, _id: { $ne: user._id } });
      if (!taken) userUpdate.primary_email = finalEmail;
    }

    await User.updateOne({ _id: user._id }, { $set: userUpdate });

    await markImagesAttached([newImageUrl]);

    // 6️⃣ Cleanup old image AFTER success, unless it is still the account avatar
    // (the first settings image is copied to user.avatar).
    if (oldImageToDelete && oldImageToDelete !== user.avatar && oldImageToDelete !== finalImage) {
      await deleteFromCloudinary([oldImageToDelete], "replaced");
    }

    return settings;

  } catch (error: any) {

    // Rollback newly uploaded image if DB failed
    logger.error('Error in addOrUpdateUserSettings', { userId, payload, error });
    if (newImageUrl) {
      await deleteFromCloudinary([newImageUrl], "save_failed");
    }

    if (error?.code === 11000) {
      throw new AppError("This email is already used by another account", 409);
    }
    if (error?.name === "ValidationError") {
      throw new AppError(error.message, 400);
    }

    throw error;
  }
}

