import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.middleware.js';
import { authorize } from '../../middleware/role.middleware.js';
import path from 'node:path';
import { AppError, ok } from '../../utils/api-response.js';
import { BACKUP_DIR, BACKUP_NAME, createBackup, listBackups } from './backup.js';
import { UserModel } from '../users/user.model.js';
import { UserRole } from '../users/user.types.js';
import { CompanyModel, HideableTab } from './company.model.js';

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v === '' ? null : v));

const companySchema = z.object({
  name: z.string().trim().min(2).max(150),
  phone: text(60),
  address: text(300),
  taxNumber: text(50),
  commercialRegister: text(50),
  footer: text(500),
  // shortcut: logo kept inline as a data URL (~300 KB max), move to file storage if it grows.
  logo: z
    .string()
    .max(420_000) // 300 KB as base64 + prefix
    .regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/)
    .nullish(),
});

const getCompany = () =>
  CompanyModel.findOneAndUpdate({ key: 'company' }, {}, { upsert: true, returnDocument: 'after' });

export const settingsRoutes = Router();

settingsRoutes.use(authenticate);

settingsRoutes.get('/company', async (_req, res) => {
  ok(res, await getCompany());
});

settingsRoutes.put('/company', authorize(UserRole.OWNER, UserRole.ADMIN), async (req, res) => {
  const input = companySchema.parse(req.body);
  ok(
    res,
    await CompanyModel.findOneAndUpdate({ key: 'company' }, input, {
      upsert: true,
      returnDocument: 'after',
    }),
  );
});

const tabsSchema = z.object({
  hiddenTabs: z.array(z.enum(HideableTab)).transform((tabs) => [
    ...new Set([
      ...tabs,
      // A visit always belongs to a rep, so without reps there are no visits.
      ...(tabs.includes(HideableTab.REPS) ? [HideableTab.VISITS] : []),
    ]),
  ]),
});

/** الإعدادات: which tabs the whole company doesn't use. It only hides them, no data changes. Clients read them from /auth/me. */
settingsRoutes.put('/tabs', authorize(UserRole.OWNER, UserRole.ADMIN), async (req, res) => {
  const { hiddenTabs } = tabsSchema.parse(req.body);
  // A rep who is still working has goods, money and an account that would disappear from every screen.
  if (
    hiddenTabs.includes(HideableTab.REPS) &&
    (await UserModel.exists({
      role: { $in: [UserRole.SALES_REP, UserRole.WAREHOUSE_REP] },
      isActive: true,
    }))
  )
    throw new AppError(409, 'Reps cannot be hidden while there are active reps');
  await CompanyModel.updateOne({ key: 'company' }, { hiddenTabs }, { upsert: true });
  ok(res, { hiddenTabs });
});

// Backups: the whole database + attachments, so the owner only.
const ownerOnly = authorize(UserRole.OWNER);

settingsRoutes.get('/backups', ownerOnly, async (_req, res) => {
  ok(res, await listBackups());
});

settingsRoutes.post('/backups', ownerOnly, async (_req, res) => {
  try {
    ok(res, await createBackup(), 201);
  } catch (err) {
    console.error('Backup failed:', err);
    throw new AppError(500, 'Backup failed');
  }
});

settingsRoutes.get('/backups/:name', ownerOnly, (req, res) => {
  const name = String(req.params.name);
  if (!BACKUP_NAME.test(name)) throw new AppError(404, 'Backup not found');
  res.download(path.join(BACKUP_DIR, name), name, (err) => {
    if (err && !res.headersSent)
      res.status(404).json({ success: false, message: 'Backup not found' });
  });
});
