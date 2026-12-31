import { Router } from 'express';
import * as invoiceController from './invoice.controller.js';
import { authenticate } from '../../middleware/auth.middleware.js';
import { authorize } from '../../middleware/role.middleware.js';
import { UserRole } from '../users/user.types.js';

export const invoiceRoutes = Router();

// Covering short invoices is warehouse work: a warehouse rep does it for their own warehouse.
const warehouseOps = authorize(UserRole.OWNER, UserRole.ADMIN, UserRole.WAREHOUSE_REP);

invoiceRoutes.use(authenticate);

invoiceRoutes.get('/', invoiceController.list);
invoiceRoutes.post('/', invoiceController.create);
invoiceRoutes.get('/short', warehouseOps, invoiceController.listShort);
invoiceRoutes.get('/:id', invoiceController.getById);
invoiceRoutes.post('/:id/cover', warehouseOps, invoiceController.cover);
invoiceRoutes.patch(
  '/:id/cancel',
  authorize(UserRole.OWNER, UserRole.ADMIN),
  invoiceController.cancel,
);
invoiceRoutes.post(
  '/:id/attachments',
  invoiceController.invoiceUpload.single,
  invoiceController.uploadAttachment,
);
invoiceRoutes.get('/:id/attachments/:attachmentId', invoiceController.downloadAttachment);
invoiceRoutes.delete('/:id/attachments/:attachmentId', invoiceController.deleteAttachment);
