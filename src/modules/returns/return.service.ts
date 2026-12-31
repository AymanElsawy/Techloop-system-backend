import { Types } from 'mongoose';
import { z } from 'zod';
import { ReturnModel, ReturnStatus } from './return.model.js';
import { InvoiceModel } from '../invoices/invoice.model.js';
import { InvoiceStatus } from '../invoices/invoice.types.js';
import { syncCustomerSummary } from '../customers/customer-balance.js';
import {
  cancelSaleReturn,
  findActiveWarehouse,
  receiveSaleReturn,
} from '../inventory/inventory.service.js';
import type { UserDocument } from '../users/user.model.js';
import { UserRole } from '../users/user.types.js';
import { AppError } from '../../utils/api-response.js';
import {
  RETURN_REJECTED,
  RETURN_REQUEST,
  STOCK_RETURNED,
  notify,
  notifyWarehouse,
} from '../notifications/notification.service.js';
import { DocumentType } from '../documents/documents.routes.js';
import { AuditAction, AuditEntity, audit } from '../audit/audit.service.js';

const objectId = z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid id');

export const createReturnSchema = z.object({
  invoiceId: objectId,
  warehouseId: objectId.nullish(), // managers only; defaults to the invoice's warehouse
  items: z
    .array(z.object({ productId: objectId, quantity: z.number().int().nonnegative(), bonusQuantity: z.number().int().nonnegative().default(0) }).refine((i) => i.quantity + i.bonusQuantity >= 1))
    .min(1)
    .refine(
      (items) => new Set(items.map((i) => i.productId)).size === items.length,
      'Duplicate product',
    ),
  notes: z.string().trim().max(1000).nullish(),
});
export const listReturnsSchema = z.object({
  customerId: objectId.optional(),
  invoiceId: objectId.optional(),
});
export const cancelReturnSchema = z.object({ reason: z.string().trim().min(3).max(500) });

const isManager = (actor: UserDocument) =>
  actor.role === UserRole.OWNER || actor.role === UserRole.ADMIN;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Reps only see (and return from) their own invoices. */
const visibility = (actor: UserDocument) => (isManager(actor) ? {} : { createdBy: actor._id });

const withRefs = [
  { path: 'customer', select: 'name governorate city phone' },
  { path: 'invoice', select: 'invoiceNumber createdAt' },
  { path: 'createdBy cancelledBy reviewedBy rep', select: 'name' },
  { path: 'warehouse', select: 'name' },
];

/** Quantity per product already returned (active or pending approval) from an invoice. */
export async function returnedQuantities(invoiceId: Types.ObjectId) {
  const rows = await ReturnModel.aggregate<{ _id: Types.ObjectId; quantity: number; bonusQuantity: number }>([
    { $match: { invoice: invoiceId, status: { $in: [ReturnStatus.ACTIVE, ReturnStatus.PENDING] } } },
    { $unwind: '$items' },
    { $group: { _id: '$items.product', quantity: { $sum: '$items.quantity' }, bonusQuantity: { $sum: { $ifNull: ['$items.bonusQuantity', 0] } } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), { quantity: r.quantity, bonusQuantity: r.bonusQuantity }]));
}

const stockItems = (items: { product: Types.ObjectId; name: string; quantity: number; bonusQuantity?: number }[]) =>
  items.map((i) => ({ product: i.product, name: i.name, quantity: i.quantity + (i.bonusQuantity ?? 0) }));

// ponytail: no transaction (standalone MongoDB), same as invoices. Stock goes in after the
// insert; the return is deleted again if that fails.
export async function createReturn(input: z.infer<typeof createReturnSchema>, actor: UserDocument) {
  const invoice = await InvoiceModel.findOne({ _id: input.invoiceId, ...visibility(actor) });
  if (!invoice) throw new AppError(404, 'Invoice not found');
  if (invoice.status !== InvoiceStatus.ACTIVE)
    throw new AppError(400, 'Cannot return from a cancelled invoice');

  const returned = await returnedQuantities(invoice._id);
  const sold = new Map(invoice.items.map((i) => [String(i.product), i]));
  const items = input.items.map(({ productId, quantity, bonusQuantity }) => {
    const line = sold.get(productId);
    if (!line) throw new AppError(400, 'Product is not on this invoice');
    const already = returned.get(productId) ?? { quantity: 0, bonusQuantity: 0 };
    const left = line.quantity - already.quantity;
    const bonusLeft = (line.bonusQuantity ?? 0) - already.bonusQuantity;
    if (quantity > left) throw new AppError(400, `Only ${left} of ${line.name} can be returned`);
    if (bonusQuantity > bonusLeft) throw new AppError(400, `Only ${bonusLeft} bonus of ${line.name} can be returned`);
    // The customer can't give back goods they never got.
    const delivered = line.quantity + (line.bonusQuantity ?? 0) - (line.shortQuantity ?? 0);
    if (quantity + bonusQuantity + already.quantity + already.bonusQuantity > delivered)
      throw new AppError(400, `Only ${delivered} of ${line.name} were delivered`);
    // Returned at the price actually paid (after the line's discount).
    const unitPrice = round2(line.unitPrice * (1 - (line.discountPercent ?? 0) / 100));
    return {
      product: line.product,
      name: line.name,
      unit: line.unit,
      unitPrice,
      unitCost: line.unitCost ?? null,
      quantity,
      bonusQuantity,
      total: round2(unitPrice * quantity),
    };
  });

  const manager = isManager(actor);
  const status = manager ? ReturnStatus.ACTIVE : ReturnStatus.PENDING;
  // A rep's returns go to their custody; a manager picks the warehouse.
  const target = manager
    ? {
        warehouse: input.warehouseId
          ? (await findActiveWarehouse(input.warehouseId))._id
          : invoice.warehouse,
        rep: null,
      }
    : { warehouse: actor.warehouse ?? invoice.warehouse, rep: actor._id };

  const last = await ReturnModel.findOne().sort({ number: -1 }).select('number');
  const doc = await ReturnModel.create({
    number: (last?.number ?? 0) + 1,
    invoice: invoice._id,
    customer: invoice.customer,
    createdBy: actor._id,
    ...target,
    items,
    total: round2(items.reduce((s, i) => s + i.total, 0)),
    notes: input.notes || null,
    status,
  });

  if (status === ReturnStatus.PENDING) {
    await doc.populate(withRefs);
    await audit(actor, AuditAction.CREATE, AuditEntity.RETURN, {
      docId: doc.id,
      title: doc.number,
      party: doc.customer,
      amount: doc.total,
    });
    await notify(
      {
        type: RETURN_REQUEST,
        docId: doc.id,
        number: doc.number,
        party: doc.customer,
        amount: doc.total,
      },
      actor,
    );
    return doc;
  }

  try {
    await receiveSaleReturn(stockItems(items), target, invoice._id, actor);
  } catch (err) {
    await doc.deleteOne();
    throw err;
  }
  await syncCustomerSummary(invoice.customer);
  if (!target.rep) await notifyWarehouse(STOCK_RETURNED, target.warehouse, actor);
  await doc.populate(withRefs);
  await audit(actor, AuditAction.CREATE, AuditEntity.RETURN, {
    docId: doc.id,
    title: doc.number,
    party: doc.customer,
    amount: doc.total,
  });
  return notifyReturn(doc, actor);
}

async function notifyReturn<T extends InstanceType<typeof ReturnModel>>(
  doc: T,
  actor: UserDocument,
  cancelled = false,
) {
  await notify(
    {
      type: DocumentType.SALE_RETURN,
      cancelled,
      docId: doc.id,
      number: doc.number,
      party: doc.customer,
      amount: doc.total,
    },
    actor,
  );
  return doc;
}

export function listReturns(
  { customerId, invoiceId }: z.infer<typeof listReturnsSchema>,
  actor: UserDocument,
) {
  return ReturnModel.find({
    ...visibility(actor),
    ...(customerId && { customer: customerId }),
    ...(invoiceId && { invoice: invoiceId }),
  })
    .sort({ createdAt: -1 })
    .populate(withRefs);
}

export async function getReturn(id: string, actor: UserDocument) {
  const doc = await ReturnModel.findOne({ _id: id, ...visibility(actor) }).populate(withRefs);
  if (!doc) throw new AppError(404, 'Return not found');
  return doc;
}

/** Only one reviewer wins: moves a pending return to `status`. */
async function claim(id: string, status: ReturnStatus, actor: UserDocument, extra = {}) {
  if (!Types.ObjectId.isValid(id) || !(await ReturnModel.exists({ _id: id })))
    throw new AppError(404, 'Return not found');
  const doc = await ReturnModel.findOneAndUpdate(
    { _id: id, status: ReturnStatus.PENDING },
    { status, reviewedBy: actor._id, reviewedAt: new Date(), ...extra },
    { returnDocument: 'after' },
  );
  if (!doc) throw new AppError(400, 'Return is no longer pending');
  return doc;
}

/** Approves a pending rep return: moves the goods into their custody and reduces the customer's debt. */
export async function approveReturn(id: string, actor: UserDocument) {
  const doc = await claim(id, ReturnStatus.ACTIVE, actor);
  try {
    await receiveSaleReturn(
      stockItems(doc.items),
      { warehouse: doc.warehouse, rep: doc.rep ?? null },
      doc.invoice,
      actor,
    );
  } catch (err) {
    await ReturnModel.updateOne(
      { _id: doc._id },
      { status: ReturnStatus.PENDING, reviewedBy: null, reviewedAt: null },
    );
    throw err;
  }
  await syncCustomerSummary(doc.customer);
  const repId = doc.createdBy;
  await doc.populate(withRefs);
  await audit(actor, AuditAction.APPROVE, AuditEntity.RETURN, {
    docId: doc.id,
    title: doc.number,
    party: doc.customer,
    amount: doc.total,
  });
  await notify(
    {
      type: DocumentType.SALE_RETURN,
      docId: doc.id,
      number: doc.number,
      party: doc.customer,
      amount: doc.total,
    },
    actor,
    repId,
  );
  return doc;
}

/** Rejects a pending rep return; no stock or balance changes. */
export async function rejectReturn(id: string, reason: string, actor: UserDocument) {
  const doc = await claim(id, ReturnStatus.REJECTED, actor, { rejectionReason: reason });
  const repId = doc.createdBy;
  await doc.populate(withRefs);
  await audit(actor, AuditAction.REJECT, AuditEntity.RETURN, {
    docId: doc.id,
    title: doc.number,
    party: doc.customer,
    amount: doc.total,
    reason,
  });
  await notify(
    {
      type: RETURN_REJECTED,
      docId: doc.id,
      number: doc.number,
      party: doc.customer,
      amount: doc.total,
    },
    actor,
    repId,
    false,
  );
  return doc;
}

/** Takes the goods out of stock again; fails if they were already sold or moved on. */
export async function cancelReturn(id: string, reason: string, actor: UserDocument) {
  const doc = await ReturnModel.findById(id);
  if (!doc) throw new AppError(404, 'Return not found');
  if (doc.status === ReturnStatus.CANCELLED) throw new AppError(400, 'Return is already cancelled');
  if (doc.status !== ReturnStatus.ACTIVE)
    throw new AppError(400, 'Only approved returns can be cancelled');

  await cancelSaleReturn(
    stockItems(doc.items),
    { warehouse: doc.warehouse, rep: doc.rep ?? null },
    doc.invoice,
    actor,
  );
  doc.set({
    status: ReturnStatus.CANCELLED,
    cancelReason: reason,
    cancelledBy: actor._id,
    cancelledAt: new Date(),
  });
  await doc.save();
  await syncCustomerSummary(doc.customer);
  await doc.populate(withRefs);
  await audit(actor, AuditAction.CANCEL, AuditEntity.RETURN, {
    docId: doc.id,
    title: doc.number,
    party: doc.customer,
    amount: doc.total,
    reason,
  });
  return notifyReturn(doc, actor, true);
}
