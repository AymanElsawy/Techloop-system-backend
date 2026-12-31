import { Schema, Types, model } from 'mongoose';
import { MovementModel } from '../inventory/inventory.model.js';
import { MovementType } from '../inventory/inventory.types.js';
import { TreasuryEntryModel } from '../treasury/treasury-entry.model.js';
import { TreasuryEntryStatus, TreasuryEntryType } from '../treasury/treasury.types.js';
import type { UserDocument } from '../users/user.model.js';
import { AuditAction, AuditEntity, audit } from '../audit/audit.service.js';
import { AppError } from '../../utils/api-response.js';
import { salesReport } from './report.service.js';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A calendar year in five numbers: bought, sold (both net of returns), cost of what was sold, expenses, profit. */
export async function yearReport(year: number) {
  const start = new Date(year, 0, 1);
  const end = new Date(year + 1, 0, 1); // exclusive
  const inYear = { createdAt: { $gte: start, $lt: end } };

  const [sales, [bought], [spent]] = await Promise.all([
    salesReport('product', start, new Date(end.getTime() - 1)),
    MovementModel.aggregate<{ total: number }>([
      {
        $match: {
          type: { $in: [MovementType.RECEIVE, MovementType.SUPPLIER_RETURN] },
          cancelledAt: null, // a cancelled return no longer counts
          ...inYear,
        },
      },
      {
        $group: {
          _id: null,
          total: {
            $sum: {
              $cond: [
                { $eq: ['$type', MovementType.SUPPLIER_RETURN] },
                { $multiply: ['$totalCost', -1] },
                '$totalCost',
              ],
            },
          },
        },
      },
    ]),
    TreasuryEntryModel.aggregate<{ total: number }>([
      { $match: { type: TreasuryEntryType.EXPENSE, status: TreasuryEntryStatus.ACTIVE, ...inYear } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
  ]);

  const { net, cost, profit } = sales.totals;
  const expenses = round2(spent?.total ?? 0);
  return {
    purchases: round2(bought?.total ?? 0),
    sales: net,
    cost,
    expenses,
    netProfit: round2(profit - expenses),
    costMissing: sales.rows.some((r) => r.costMissing),
  };
}

type YearReport = Awaited<ReturnType<typeof yearReport>>;

/**
 * تقفيل السنة: the year's numbers as they were when a manager closed it. A later cancellation or
 * bounced cheque from that year doesn't rewrite it. Old documents are not locked.
 */
const YearClosingModel = model(
  'YearClosing',
  new Schema(
    {
      year: { type: Number, required: true, unique: true },
      report: { type: Schema.Types.Mixed, required: true }, // YearReport
      closedBy: { type: Types.ObjectId, ref: 'User', required: true },
    },
    { timestamps: true },
  ),
);

const hasEnded = (year: number) => new Date() >= new Date(year + 1, 0, 1);

/** The saved closing, or the live numbers of a year that is still open. */
export async function getYear(year: number) {
  if (year > new Date().getFullYear()) throw new AppError(400, 'Year has not started');
  const closing = await YearClosingModel.findOne({ year }).populate<{
    closedBy: { name: string } | null;
  }>('closedBy', 'name');
  return {
    year,
    ended: hasEnded(year),
    closing: closing && { closedBy: closing.closedBy?.name ?? '—', closedAt: closing.createdAt },
    report: closing ? (closing.report as YearReport) : await yearReport(year),
  };
}

export async function closeYear(year: number, actor: UserDocument) {
  if (!hasEnded(year)) throw new AppError(400, 'Year has not ended');
  const report = await yearReport(year);
  await YearClosingModel.create({ year, report, closedBy: actor._id }); // closed already = 409
  await audit(actor, AuditAction.CREATE, AuditEntity.YEAR_CLOSING, {
    docId: year,
    title: year,
    amount: report.netProfit,
  });
  return getYear(year);
}

export async function cancelYear(year: number, reason: string, actor: UserDocument) {
  const closing = await YearClosingModel.findOneAndDelete({ year });
  if (!closing) throw new AppError(404, 'Closing not found');
  await audit(actor, AuditAction.CANCEL, AuditEntity.YEAR_CLOSING, {
    docId: year,
    title: year,
    amount: (closing.report as YearReport).netProfit,
    reason,
  });
  return getYear(year);
}
