import { Schema, Types, model } from 'mongoose';
import { DocumentType } from '../documents/documents.routes.js';
import { UserModel, type UserDocument } from '../users/user.model.js';
import { UserRole } from '../users/user.types.js';

export const SUPPLIER_PAYMENT = 'SUPPLIER_PAYMENT';
export const VISIT = 'VISIT';
// Stock alerts (managers only, no actor): docId is the product.
export const LOW_STOCK = 'LOW_STOCK';
export const EXPIRY_SOON = 'EXPIRY_SOON';
export const REP_EXPENSE = 'REP_EXPENSE'; // a rep spent from their cash box
// To the rep only: management took their cash box. No details, not opened on tap.
export const CASH_TAKEN = 'CASH_TAKEN';
// To a warehouse rep: someone else added stock to / returned goods into their warehouse. No details.
export const STOCK_ADDED = 'STOCK_ADDED';
export const STOCK_RETURNED = 'STOCK_RETURNED';
// A cheque is due within 2 days (no actor). CHEQUE_DUE: received from a customer, docId is the
// invoice / collection. SUPPLIER_CHEQUE_DUE: written to a supplier, docId is the supplier.
export const CHEQUE_DUE = 'CHEQUE_DUE';
export const SUPPLIER_CHEQUE_DUE = 'SUPPLIER_CHEQUE_DUE';
// To owners: the nightly check fixed `quantity` stored balances (details in سجل العمليات).
export const BALANCES_FIXED = 'BALANCES_FIXED';
// طلب عهدة: a rep asked for goods (to managers + that warehouse's reps; party = the rep), and the
// rep is told when it's rejected. When it's issued the rep gets the usual ISSUE.
export const CUSTODY_REQUEST = 'CUSTODY_REQUEST';
export const CUSTODY_REJECTED = 'CUSTODY_REJECTED';
// To the rep only: management counted their custody. docId is the ADJUST movement.
export const CUSTODY_COUNTED = 'CUSTODY_COUNTED';
// Return approval: a rep created a return (to managers; party = customer, amount), and the rep is
// told when it's rejected. When approved they get the usual SALE_RETURN.
export const RETURN_REQUEST = 'RETURN_REQUEST';
export const RETURN_REJECTED = 'RETURN_REJECTED';
// An invoice sold more than was available (to managers, instead of the usual SALE), and later it was
// covered from the warehouse (to its seller and every manager except whoever covered it). docId is the
// invoice, party the customer, quantity what is still missing (0 = all covered).
export const INVOICE_SHORT = 'INVOICE_SHORT';
export const INVOICE_COVERED = 'INVOICE_COVERED';
const EXTRA_TYPES = [
  SUPPLIER_PAYMENT,
  VISIT,
  LOW_STOCK,
  EXPIRY_SOON,
  REP_EXPENSE,
  CASH_TAKEN,
  STOCK_ADDED,
  STOCK_RETURNED,
  CHEQUE_DUE,
  SUPPLIER_CHEQUE_DUE,
  BALANCES_FIXED,
  CUSTODY_REQUEST,
  CUSTODY_REJECTED,
  CUSTODY_COUNTED,
  RETURN_REQUEST,
  RETURN_REJECTED,
  INVOICE_SHORT,
  INVOICE_COVERED,
] as const;
type NotificationType = DocumentType | (typeof EXTRA_TYPES)[number];

const refSchema = new Schema(
  { id: { type: String, required: true }, name: { type: String, required: true } },
  { _id: false },
);

// Data only: web and mobile build the (Arabic) text from it.
const NotificationModel = model(
  'Notification',
  new Schema(
    {
      user: { type: Types.ObjectId, ref: 'User', required: true }, // recipient
      type: {
        type: String,
        enum: [...Object.values(DocumentType), ...EXTRA_TYPES],
        required: true,
      },
      cancelled: { type: Boolean, default: false },
      docId: { type: String, required: true }, // opened on tap; the supplier for SUPPLIER_PAYMENT
      number: { type: String, default: null },
      actor: { type: refSchema, default: null }, // null for stock alerts
      party: { type: refSchema, default: null }, // customer, rep, supplier, or product
      amount: { type: Number, default: null },
      quantity: { type: Number, default: null }, // stock alerts: total left; INVOICE_SHORT / COVERED: still missing
      expiryDate: { type: Date, default: null }, // EXPIRY_SOON
      dueDate: { type: Date, default: null }, // CHEQUE_DUE / SUPPLIER_CHEQUE_DUE
      readAt: { type: Date, default: null },
    },
    {
      timestamps: true,
      toJSON: {
        transform: (_doc, ret: Record<string, unknown>) => {
          ret.id = String(ret._id);
          delete ret._id;
          delete ret.__v;
          delete ret.user;
          return ret;
        },
      },
    },
  ).index({ user: 1, createdAt: -1 }),
);

/** A populated ref ({ _id/id, name }) or a plain id, snapshotted as { id, name }. */
const ref = (doc: unknown) => {
  const d = doc as { id?: string; name?: string } | null | undefined;
  return d?.id && d.name ? { id: d.id, name: d.name } : null;
};

type Event = {
  type: NotificationType;
  cancelled?: boolean;
  docId: unknown;
  number: unknown;
  party?: unknown; // populated doc with a name
  amount?: number | null;
  quantity?: number | null;
  expiryDate?: Date | null;
  dueDate?: Date | null;
};

/**
 * Tells every active owner/admin (and `rep`, if given) about a change, except whoever made it.
 * `actor` null = a system alert, sent to all of them.
 * Never throws: a failed notification must not fail the operation that already happened.
 */
export async function notify(
  event: Event,
  actor: UserDocument | null,
  rep?: Types.ObjectId | null,
  toManagers = true,
) {
  try {
    const managers = toManagers
      ? await UserModel.find({
          role: { $in: [UserRole.OWNER, UserRole.ADMIN] },
          isActive: true,
        }).select('_id')
      : [];
    const users = new Set([...managers.map((m) => String(m._id)), ...(rep ? [String(rep)] : [])]);
    if (actor) users.delete(String(actor._id));
    if (!users.size) return;
    const data = {
      type: event.type,
      cancelled: event.cancelled ?? false,
      docId: String(event.docId),
      number: event.number == null ? null : String(event.number),
      actor: actor && { id: actor.id as string, name: actor.name },
      party: ref(event.party),
      amount: event.amount ?? null,
      quantity: event.quantity ?? null,
      expiryDate: event.expiryDate ?? null,
      dueDate: event.dueDate ?? null,
    };
    await NotificationModel.insertMany([...users].map((user) => ({ ...data, user })));
  } catch (err) {
    console.error('notify failed', err);
  }
}

/** True when this exact alert was already sent (to anyone); scheduled alerts use it to send once. */
export const wasNotified = (type: NotificationType, docId: string, number: string | null, dueDate: Date) =>
  NotificationModel.exists({ type, docId, number, dueDate }).then(Boolean);

/** Tells the warehouse reps of `warehouse` (except the actor) that its stock changed. Never throws. */
export async function notifyWarehouse(
  type: typeof STOCK_ADDED | typeof STOCK_RETURNED,
  warehouse: Types.ObjectId,
  actor: UserDocument,
) {
  try {
    const reps = await UserModel.find({
      role: UserRole.WAREHOUSE_REP,
      warehouse,
      isActive: true,
      _id: { $ne: actor._id },
    }).select('_id');
    if (reps.length)
      await NotificationModel.insertMany(
        reps.map((r) => ({ user: r._id, type, docId: String(warehouse), number: null })),
      );
  } catch (err) {
    console.error('notify failed', err);
  }
}

// ponytail: no cleanup; add a TTL index when the collection grows. The cap only applies without `?page=`.
export const listNotifications = (actor: UserDocument) =>
  NotificationModel.find({ user: actor._id }).sort({ createdAt: -1 }).limit(100);

export const unreadCount = (actor: UserDocument) =>
  NotificationModel.countDocuments({ user: actor._id, readAt: null });

export const markAllRead = (actor: UserDocument) =>
  NotificationModel.updateMany({ user: actor._id, readAt: null }, { readAt: new Date() });
