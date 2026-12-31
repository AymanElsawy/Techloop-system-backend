import type { Types } from 'mongoose';
import { AuditAction, type AuditEntity, audit } from './audit.service.js';
import { AppError } from '../../utils/api-response.js';
import type { UserDocument } from '../users/user.model.js';
import { UserRole } from '../users/user.types.js';

type Attachment = { _id: Types.ObjectId; kind: string; originalName: string; uploadedBy: unknown };
type Doc = {
  _id: Types.ObjectId;
  attachments: { id(id: string): unknown; pull(id: Types.ObjectId): unknown };
  save(): Promise<unknown>;
};

/**
 * Takes a receipt/cheque image off an invoice or collection: managers any, others only their own.
 * The file stays on disk (it's financial evidence) and the removal goes to the audit log.
 */
export async function removeAttachment(
  doc: Doc,
  attachmentId: string,
  actor: UserDocument,
  entity: AuditEntity,
  title: string,
  party: unknown,
) {
  const attachment = doc.attachments.id(attachmentId) as Attachment | null;
  if (!attachment) throw new AppError(404, 'Attachment not found');
  const owner = (attachment.uploadedBy as { _id: unknown })._id;
  if (![UserRole.OWNER, UserRole.ADMIN].includes(actor.role) && String(owner) !== actor.id) {
    throw new AppError(403, 'You can only remove files you uploaded');
  }
  const label = `${attachment.kind === 'CHEQUE' ? 'صورة الشيك' : 'إيصال'}: ${attachment.originalName}`;
  doc.attachments.pull(attachment._id);
  await doc.save();
  await audit(actor, AuditAction.UPDATE, entity, {
    docId: doc._id,
    title,
    party,
    before: { attachments: label },
    after: { attachments: null },
  });
}
