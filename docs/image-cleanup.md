# Cloudinary cleanup

Images are deleted on Cloudinary without ever being lost track of.

## How it works

- **Upload tracking.** `uploadToCloudinary` records each upload in `image_uploads`. The caller calls
  `markImagesAttached([...urls])` once the listing, review or profile that uses it is saved, which removes the row.
  Callers today: `PropertyService.uploadPropertyImage`, `addReview`, `addOrUpdateUserSettings`. **A new upload path must
  call `markImagesAttached` after its save**, or the image is treated as an orphan after an hour (the job first checks
  that no listing, review, profile or avatar uses the URL, so a live image is never deleted, but a warning is logged).
- **Deleting.** `deleteFromCloudinary(urls, reason)` tries Cloudinary now (100 ids per call). Ids Cloudinary did not
  delete, or all of them if the call throws, go to the `image_cleanup` queue. It never throws.
  `not_found` counts as deleted.
- **The `image-cleanup` job** (every 30 minutes, through the scheduler tick):
  1. uploads still pending after 1 hour are queued (`abandoned_upload`), unless the URL is in use;
  2. pending queue rows are deleted in batches of 100 (up to 500 per run); a row that fails 5 times is marked `failed`.
  Done rows are dropped after 30 days (TTL); failed rows stay until someone looks at them.

Reasons recorded: `admin_delete`, `owner_delete`, `replaced`, `save_failed`, `abandoned_upload`.

Covered paths: admin listing delete (now includes the deleted reviews' images), admin review delete, owner listing
delete, owner image delete, image replace (old image deleted only after the save), and failed saves. There is no
account deletion and no purge of long-expired listings yet; when they are built they should call `deleteFromCloudinary`.

Inspect the queue in Mongo:

```js
db.image_cleanup.aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }])
db.image_cleanup.find({ status: "failed" }).sort({ updatedAt: -1 }).limit(20)
```

## Later (design only, not built)

**Reconciliation** (a weekly job, `image-reconcile`):
1. Page through Cloudinary with the Admin API (`resources` by prefix `properties/`, `propTriz/review`, `propTriz/user`,
   500 per page, `next_cursor` stored in `job_runs.lastResult` so each run continues where the last stopped).
2. For each page, collect `secure_url`s and check them with the same `urlsInUse` query the job uses.
3. Assets older than 7 days that nothing uses are queued with reason `reconcile` (never deleted inline), so they go
   through the same retry and audit path. A dry-run flag reports counts only; run it dry first.
4. The reverse check (database URLs whose asset is gone) is reported, not fixed: listings with a broken image.
Admin API calls count against the hourly Admin API limit (500/hour on the free plan), so keep pages and runs small.

**Dashboard card** (System page, "Image storage"):
- From `image_cleanup`: pending, failed (with a link to the latest 20 failures and their `lastError`), done in the last 7 days.
- From `image_uploads`: pending uploads older than 1 hour (should be about 0; more means a caller is not marking attachments).
- From Cloudinary `usage` (cached for an hour): storage used against the plan limit, so a full account is seen early.
- A "Retry failed" button that sets failed rows back to pending (audited as a new `image.retry` action).
