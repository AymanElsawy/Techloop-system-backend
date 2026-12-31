import { CollectionModel } from './collection.model.js';
import { CollectionStatus } from './collection.types.js';
import type { CreateCollectionInput, ListCollectionsFilters } from './collection.validation.js';
import { getCustomerById } from '../customers/customer.service.js';
import { getCollectableDebt, syncCustomerSummary } from '../customers/customer-balance.js';
import { DepositStatus } from '../treasury/treasury.types.js';
import { AttachmentKind, PaymentMethod } from '../invoices/invoice.types.js';
import type { UserDocument } from '../users/user.model.js';
import { UserRole } from '../users/user.types.js';
import { AppError } from '../../utils/api-response.js';
import { assertLinkableVisit } from '../visits/visit.service.js';
import { notify } from '../notifications/notification.service.js';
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
  { path: 'deposit', select: 'number createdAt' },
];

/** Reps only see collections they created. */
const visibility = (actor: UserDocument) => (isManager(actor) ? {} : { createdBy: actor._id });

// ponytail: the debt check and insert are not atomic; two simultaneous collections for the
// same customer could together exceed the debt. Fine at current volume; lock per customer if needed.
export async function createCollection(input: CreateCollectionInput, actor: UserDocument) {
  const customer = await getCustomerById(input.customerId, actor);
  const visit = input.visitId
    ? await assertLinkableVisit(input.visitId, input.customerId, actor)
    : null;
  const amount = round2(input.amount);

  // Money a rep already collected is deducted from the debt right away, so it can't be collected twice.
  const debt = await getCollectableDebt(customer._id);
  if (amount > debt) {
    throw new AppError(400, `Amount exceeds the customer's debt (${debt})`);
  }

  const isCheque = input.paymentMethod === PaymentMethod.CHEQUE;
  const collection = await CollectionModel.create({
    receiptNumber: input.receiptNumber,
    customer: customer._id,
    createdBy: actor._id,
    visit: visit?._id ?? null,
    amount,
    paymentMethod: input.paymentMethod,
    chequeNumber: isCheque ? (input.chequeNumber ?? null) : null,
    chequeDueDate: isCheque ? (input.chequeDueDate ?? null) : null,
    notes: input.notes || null,
    // A rep keeps the money until handing it to the treasury; a manager receives it directly.
    depositStatus: isManager(actor) ? DepositStatus.DEPOSITED : DepositStatus.PENDING,
    depositedAt: isManager(actor) ? new Date() : null,
  });

  await syncCustomerSummary(customer._id);
  return notifyCollection(await collection.populate(withRefs), actor);
}

async function notifyCollection<T extends InstanceType<typeof CollectionModel>>(
  collection: T,
  actor: UserDocument,
  cancelled = false,
) {
  await notify(
    {
      type: DocumentType.COLLECTION,
      cancelled,
      docId: collection.id,
      number: collection.receiptNumber,
      party: collection.customer,
      amount: collection.amount,
    },
    actor,
  );
  return collection;
}

export function listCollections(
  { customerId, visitId }: ListCollectionsFilters,
  actor: UserDocument,
) {
  return CollectionModel.find({
    ...visibility(actor),
    ...(customerId && { customer: customerId }),
    ...(visitId && { visit: visitId }),
  })
    .sort({ createdAt: -1 })
    .populate(withRefs);
}

export async function getCollectionById(id: string, actor: UserDocument) {
  const collection = await CollectionModel.findOne({ _id: id, ...visibility(actor) }).populate(
    withRefs,
  );
  if (!collection) throw new AppError(404, 'Collection not found');
  return collection;
}

export async function cancelCollection(id: string, reason: string, actor: UserDocument) {
  const collection = await getCollectionById(id, actor);
  if (collection.status === CollectionStatus.CANCELLED)
    throw new AppError(400, 'Collection is already cancelled');

  collection.set({
    status: CollectionStatus.CANCELLED,
    cancelReason: reason,
    cancelledBy: actor._id,
    cancelledAt: new Date(),
  });
  await collection.save();
  await syncCustomerSummary(collection.customer._id);
  await audit(actor, AuditAction.CANCEL, AuditEntity.COLLECTION, {
    docId: collection.id,
    title: collection.receiptNumber,
    party: collection.customer,
    amount: collection.amount,
    reason,
  });
  return notifyCollection(await collection.populate(withRefs), actor, true);
}

export async function addAttachment(
  id: string,
  kind: AttachmentKind,
  file: Express.Multer.File,
  actor: UserDocument,
) {
  const collection = await getCollectionById(id, actor);
  collection.attachments.push({
    kind,
    fileName: file.filename,
    originalName: file.originalname,
    mimeType: file.mimetype,
    size: file.size,
    uploadedBy: actor._id,
  });
  await collection.save();
  return collection.populate(withRefs);
}

export async function deleteAttachment(id: string, attachmentId: string, actor: UserDocument) {
  const collection = await getCollectionById(id, actor);
  await removeAttachment(
    collection,
    attachmentId,
    actor,
    AuditEntity.COLLECTION,
    collection.receiptNumber,
    collection.customer,
  );
  return collection;
}

export async function getAttachment(id: string, attachmentId: string, actor: UserDocument) {
  const collection = await CollectionModel.findOne({ _id: id, ...visibility(actor) });
  const attachment = collection?.attachments.id(attachmentId);
  if (!attachment) throw new AppError(404, 'Attachment not found');
  return attachment;
}
