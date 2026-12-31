import { InvoiceModel } from './invoice.model.js';
import { AttachmentKind, InvoiceStatus, PaymentMethod } from './invoice.types.js';
import type { CreateInvoiceInput, ListInvoicesFilters } from './invoice.validation.js';
import {
  dueDateFor,
  getCollectableDebt,
  getOverdue,
  syncCustomerSummary,
} from '../customers/customer-balance.js';
import { DepositStatus } from '../treasury/treasury.types.js';
import { CustomerStatus } from '../customers/customer.types.js';
import { getCustomerById } from '../customers/customer.service.js';
import { ProductModel } from '../products/product.model.js';
import { UserModel, type UserDocument } from '../users/user.model.js';
import { UserRole } from '../users/user.types.js';
import { AppError } from '../../utils/api-response.js';
import { assertLinkableVisit } from '../visits/visit.service.js';
import {
  assertWarehouseAccess,
  coverShort,
  logSale,
  returnSale,
  takeForSale,
} from '../inventory/inventory.service.js';
import { StockModel } from '../inventory/inventory.model.js';
import { MovementType } from '../inventory/inventory.types.js';
import { ReturnModel, ReturnStatus } from '../returns/return.model.js';
import { INVOICE_COVERED, INVOICE_SHORT, notify } from '../notifications/notification.service.js';
import { DocumentType } from '../documents/documents.routes.js';
import { AuditAction, AuditEntity, audit } from '../audit/audit.service.js';
import { removeAttachment } from '../audit/remove-attachment.js';

const isManager = (actor: UserDocument) =>
  actor.role === UserRole.OWNER || actor.role === UserRole.ADMIN;

const round2 = (n: number) => Math.round(n * 100) / 100;

const withRefs = [
  { path: 'customer', select: 'name governorate city phone' },
  { path: 'createdBy cancelledBy attachments.uploadedBy', select: 'name' },
  { path: 'visit', select: 'purpose status scheduledAt' },
  { path: 'warehouse', select: 'name' },
  { path: 'deposit', select: 'number createdAt' },
];

/** Reps only see invoices they created. */
const visibility = (actor: UserDocument) => (isManager(actor) ? {} : { createdBy: actor._id });

// ponytail: no multi-document transaction (MongoDB runs standalone). Stock is taken
// first (put back if the invoice insert fails); customer summary follows. Run MongoDB as a replica set and
// wrap createInvoice/cancelInvoice in a session if partial writes ever become a problem.
export async function createInvoice(input: CreateInvoiceInput, actor: UserDocument) {
  const customer = await getCustomerById(input.customerId, actor);
  if (customer.status === CustomerStatus.REJECTED) {
    throw new AppError(400, 'Cannot invoice a rejected customer');
  }
  const visit = input.visitId
    ? await assertLinkableVisit(input.visitId, input.customerId, actor)
    : null;

  // A manager may assign the sale to a rep: only whose sale it is changes. Limits, stock and money stay the manager's.
  const assignedRep =
    isManager(actor) && input.salesRepId
      ? await UserModel.findOne({
          _id: input.salesRepId,
          role: UserRole.SALES_REP,
          isActive: true,
        })
      : null;
  if (isManager(actor) && input.salesRepId && !assignedRep)
    throw new AppError(400, 'Sales rep not found');

  const productIds = input.items.map((i) => i.productId);
  const products = await ProductModel.find({ _id: { $in: productIds }, isActive: true });
  if (products.length !== productIds.length)
    throw new AppError(400, 'One or more products are not available');
  const byId = new Map(products.map((p) => [p.id as string, p]));

  // The seller sets each line's price (defaults to the product's sale price). A rep's discount is capped at the customer's.
  const maxDiscount = isManager(actor) ? 100 : (customer.discountPercent ?? 0);
  const items = input.items.map(({ productId, quantity, bonusQuantity, unitPrice, discountPercent }) => {
    const p = byId.get(productId)!;
    const discount = discountPercent ?? customer.discountPercent ?? 0;
    const price = round2(unitPrice ?? p.price);
    if (discount > maxDiscount)
      throw new AppError(400, `Discount above the allowed ${maxDiscount}%`);
    return {
      product: p._id,
      name: p.name,
      unit: p.unit,
      unitPrice: price,
      listPrice: p.price,
      unitCost: p.avgCost ?? p.lastCost ?? null,
      discountPercent: discount,
      quantity,
      bonusQuantity,
      total: round2(price * quantity * (1 - discount / 100)),
    };
  });
  const total = round2(items.reduce((sum, i) => sum + i.total, 0));
  const gross = round2(items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0));
  const paidAmount = round2(input.paidAmount);

  // Anything paid above the invoice total settles the customer's previous debt.
  // ponytail: debt check and insert are not atomic (same as collections).
  const previousDebt = await getCollectableDebt(customer._id);
  if (paidAmount > round2(total + previousDebt)) {
    throw new AppError(
      400,
      `Paid amount cannot exceed the invoice total plus the customer's previous debt (${round2(total + previousDebt)})`,
    );
  }

  // A rep can't take the customer over the credit limit; a paid-down invoice is always fine.
  const debtAfter = round2(previousDebt + total - paidAmount);
  // Until management approves the customer, a rep only sells fully paid, without cheques.
  if (!isManager(actor) && customer.status === CustomerStatus.PENDING) {
    const cheque = paidAmount > 0 && input.paymentMethod === PaymentMethod.CHEQUE;
    if (debtAfter > previousDebt || cheque)
      throw new AppError(400, 'Customer is not approved yet: full payment only, no cheques');
  }
  const limit = customer.creditLimit;
  if (!isManager(actor) && limit != null && debtAfter > limit && debtAfter > previousDebt) {
    throw new AppError(400, `Credit limit exceeded (${limit})`);
  }
  // Nor sell more on credit while the customer has invoices past due.
  if (!isManager(actor) && debtAfter > previousDebt) {
    const overdue = await getOverdue(customer._id);
    if (overdue > 0) throw new AppError(400, `Customer has overdue invoices (${overdue})`);
  }

  const sale = await takeForSale(
    items.map((i) => ({ product: i.product, name: i.name, quantity: i.quantity + i.bonusQuantity })),
    input.warehouseId,
    actor,
    input.allowShort,
  );
  items.forEach((item, idx) => {
    const { fromCustody, short } = sale.items[idx]!;
    Object.assign(item, { fromCustody, shortQuantity: short });
  });

  const isCheque = paidAmount > 0 && input.paymentMethod === PaymentMethod.CHEQUE;
  const invoice = await InvoiceModel.create({
    invoiceNumber: input.invoiceNumber,
    customer: customer._id,
    createdBy: (assignedRep ?? actor)._id,
    visit: visit?._id ?? null,
    warehouse: sale.warehouse,
    rep: sale.rep,
    items,
    total,
    discount: round2(gross - total),
    dueDate: dueDateFor(customer.paymentTermDays),
    paidAmount,
    remaining: round2(Math.max(total - paidAmount, 0)),
    previousDebtPaid: round2(Math.max(paidAmount - total, 0)),
    paymentMethod: paidAmount > 0 ? input.paymentMethod : null,
    // Same as collections: a rep's up-front payment waits in their cash box until handover.
    depositStatus:
      paidAmount > 0 ? (isManager(actor) ? DepositStatus.DEPOSITED : DepositStatus.PENDING) : null,
    depositedAt: paidAmount > 0 && isManager(actor) ? new Date() : null,
    chequeNumber: isCheque ? (input.chequeNumber ?? null) : null,
    chequeDueDate: isCheque ? (input.chequeDueDate ?? null) : null,
    notes: input.notes || null,
  }).catch(async (err: unknown) => {
    await returnSale(sale);
    throw err;
  });

  await logSale(MovementType.SALE, { ...sale, invoice: invoice._id }, actor);
  await syncCustomerSummary(customer._id);
  return notifyInvoice(await invoice.populate(withRefs), actor, false, assignedRep?._id);
}

async function notifyInvoice<T extends InstanceType<typeof InvoiceModel>>(
  invoice: T,
  actor: UserDocument,
  cancelled = false,
  rep?: UserDocument['_id'],
) {
  const short = invoice.items.reduce((sum, i) => sum + (i.shortQuantity ?? 0), 0);
  await notify(
    {
      ...(short > 0 && !cancelled
        ? { type: INVOICE_SHORT, quantity: short }
        : { type: DocumentType.SALE }),
      cancelled,
      docId: invoice.id,
      number: invoice.invoiceNumber,
      party: invoice.customer,
      amount: invoice.total,
    },
    actor,
    rep,
  );
  return invoice;
}

export function listInvoices({ customerId, visitId }: ListInvoicesFilters, actor: UserDocument) {
  return InvoiceModel.find({
    ...visibility(actor),
    ...(customerId && { customer: customerId }),
    ...(visitId && { visit: visitId }),
  })
    .sort({ createdAt: -1 })
    .populate(withRefs);
}

/** What a warehouse rep gets of an invoice to hand its goods over: no prices, payments or customer details. */
function warehouseView(invoice: {
  id?: string;
  invoiceNumber: string;
  customer: unknown;
  createdBy: unknown;
  warehouse: unknown;
  status: string;
  createdAt: Date;
  items: {
    product: unknown;
    name: string;
    unit?: string | null;
    quantity: number;
    bonusQuantity?: number | null;
    shortQuantity?: number | null;
    available?: number;
  }[];
}) {
  const { id, invoiceNumber, createdBy, warehouse, status, createdAt } = invoice;
  const customer = invoice.customer as { id: string; name: string };
  return {
    id,
    invoiceNumber,
    customer: { id: customer.id, name: customer.name },
    createdBy,
    warehouse,
    status,
    createdAt,
    items: invoice.items.map((i) => ({
      product: i.product,
      name: i.name,
      unit: i.unit,
      quantity: i.quantity,
      bonusQuantity: i.bonusQuantity,
      shortQuantity: i.shortQuantity,
      available: i.available,
    })),
  };
}

/**
 * Invoices with goods not handed over yet, oldest first; `available` = in the invoice's warehouse
 * now. A warehouse rep only gets their warehouse's.
 */
export async function listShortInvoices(actor: UserDocument) {
  const isWarehouseRep = actor.role === UserRole.WAREHOUSE_REP;
  if (isWarehouseRep && !actor.warehouse) return [];
  const invoices = await InvoiceModel.find({
    status: InvoiceStatus.ACTIVE,
    'items.shortQuantity': { $gt: 0 },
    ...(isWarehouseRep && { warehouse: actor.warehouse }),
  })
    .sort({ createdAt: 1 })
    .populate(withRefs);
  const stock = await StockModel.find({
    rep: null,
    warehouse: { $in: invoices.map((i) => i.warehouse._id) },
    product: { $in: invoices.flatMap((i) => i.items.map((l) => l.product)) },
  });
  const onHand = new Map(stock.map((s) => [`${s.warehouse}:${s.product}`, s.quantity]));
  return invoices.map((invoice) => {
    const json = invoice.toJSON();
    const full = {
      ...json,
      items: json.items.map((i) => ({
        ...i,
        available: onHand.get(`${invoice.warehouse._id}:${i.product}`) ?? 0,
      })),
    };
    return isWarehouseRep ? warehouseView(full) : full;
  });
}

/** تغطية فاتورة (managers, and the warehouse rep of its warehouse): hands over what its warehouse has now of the missing goods. */
export async function coverInvoice(id: string, actor: UserDocument) {
  const invoice = await InvoiceModel.findById(id);
  if (!invoice) throw new AppError(404, 'Invoice not found');
  assertWarehouseAccess(actor, invoice.warehouse);
  if (invoice.status !== InvoiceStatus.ACTIVE) throw new AppError(400, 'Invoice is cancelled');
  if (!invoice.items.some((i) => (i.shortQuantity ?? 0) > 0))
    throw new AppError(400, 'Invoice has no missing quantity');
  await coverShort(invoice, actor);
  const covered = (await InvoiceModel.findById(id).populate(withRefs))!;
  await notify(
    {
      type: INVOICE_COVERED,
      docId: covered.id,
      number: covered.invoiceNumber,
      party: covered.customer,
      quantity: covered.items.reduce((sum, i) => sum + (i.shortQuantity ?? 0), 0),
    },
    actor,
    invoice.createdBy,
  );
  return actor.role === UserRole.WAREHOUSE_REP ? warehouseView(covered.toJSON()) : covered;
}

export async function getInvoiceById(id: string, actor: UserDocument) {
  const invoice = await InvoiceModel.findOne({ _id: id, ...visibility(actor) }).populate(withRefs);
  if (!invoice) throw new AppError(404, 'Invoice not found');
  return invoice;
}

export async function cancelInvoice(id: string, reason: string, actor: UserDocument) {
  const { _id } = await getInvoiceById(id, actor);
  if (
    await ReturnModel.exists({
      invoice: _id,
      status: { $in: [ReturnStatus.ACTIVE, ReturnStatus.PENDING] },
    })
  )
    throw new AppError(400, 'Cancel the returns of this invoice first');

  // Claimed atomically: a second cancel, or goods covering this invoice right now, can't make what
  // goes back differ from what went out.
  const invoice = await InvoiceModel.findOneAndUpdate(
    { _id, status: InvoiceStatus.ACTIVE },
    {
      status: InvoiceStatus.CANCELLED,
      cancelReason: reason,
      cancelledBy: actor._id,
      cancelledAt: new Date(),
    },
    { returnDocument: 'after' },
  ).populate(withRefs);
  if (!invoice) throw new AppError(400, 'Invoice is already cancelled');
  const sale = {
    warehouse: invoice.warehouse._id,
    rep: invoice.rep ?? null,
    items: invoice.items.map((i) => ({
      product: i.product,
      name: i.name,
      quantity: i.quantity + (i.bonusQuantity ?? 0) - (i.shortQuantity ?? 0), // only what went out
      fromCustody: i.fromCustody ?? 0,
    })),
  };
  await returnSale(sale);
  await logSale(MovementType.SALE_CANCEL, { ...sale, invoice: invoice._id }, actor);
  await syncCustomerSummary(invoice.customer._id);
  await audit(actor, AuditAction.CANCEL, AuditEntity.INVOICE, {
    docId: invoice.id,
    title: invoice.invoiceNumber,
    party: invoice.customer,
    amount: invoice.total,
    reason,
  });
  return notifyInvoice(await invoice.populate(withRefs), actor, true);
}

export async function addAttachment(
  id: string,
  kind: AttachmentKind,
  file: Express.Multer.File,
  actor: UserDocument,
) {
  const invoice = await getInvoiceById(id, actor);
  invoice.attachments.push({
    kind,
    fileName: file.filename,
    originalName: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
    uploadedBy: actor._id,
  });
  await invoice.save();
  return invoice.populate(withRefs);
}

export async function deleteAttachment(id: string, attachmentId: string, actor: UserDocument) {
  const invoice = await getInvoiceById(id, actor);
  await removeAttachment(
    invoice,
    attachmentId,
    actor,
    AuditEntity.INVOICE,
    invoice.invoiceNumber,
    invoice.customer,
  );
  return invoice;
}

/** Returns the stored file info for an attachment the actor is allowed to see. */
export async function getAttachment(id: string, attachmentId: string, actor: UserDocument) {
  const invoice = await InvoiceModel.findOne({ _id: id, ...visibility(actor) });
  const attachment = invoice?.attachments.id(attachmentId);
  if (!attachment) throw new AppError(404, 'Attachment not found');
  return attachment;
}
