import { Request, Response } from 'express';
import * as userSettingsService from '../services/userSettings.service';
import logger from '../config/loggingConfig';
import { IUser } from '../types';
import AppError from '../utils/errors';

export class UserSettingsController {

  getSettings = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = req.currentUser?._id.toString() as string;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const settings = await userSettingsService.getUserSettings(userId);
      res.status(200).json(settings);
    } catch (error) {
      this.handleError(error, res);
    }
  };

  addOrUpdateSettings = async (req: Request, res: Response): Promise<void> => {
    try {
      const currentUser = req.currentUser as IUser;

      const file = req.file as Express.Multer.File | undefined;
      const formData = req.body;
      logger.info('Received addOrUpdateSettings request', { userId: currentUser._id, formData });

      const settings = await userSettingsService.addOrUpdateUserSettings(
        currentUser._id.toString(),
        formData,
        file
      );

      res.status(200).json(settings);      
    } catch (error) {
      logger.error('addOrUpdateSettings error:', { error });
      this.handleError(error, res);
    }
  };

  private handleError(error: unknown, res: Response): void {
    // Known problems (bad account type, email taken, ...) keep their status and
    // message so the app can show it; anything else stays a plain 500.
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ error: error.message, message: error.message });
      return;
    }
    logger.error('UserSettingsController error:', { error });
    res.status(500).json({ error: 'Internal server error' });
  }
}

