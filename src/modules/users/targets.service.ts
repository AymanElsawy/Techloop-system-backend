import { Types } from 'mongoose';
import { UserModel } from './user.model.js';
import { UserRole } from './user.types.js';
import { InvoiceModel } from '../invoices/invoice.model.js';
import { InvoiceStatus } from '../invoices/invoice.types.js';
import { CollectionModel } from '../collections/collection.model.js';
import { CollectionStatus } from '../collections/collection.types.js';
import { ReturnModel, ReturnStatus } from '../returns/return.model.js';
import {
  ChequeStatus,
  TreasuryEntryStatus,
  TreasuryEntryType,
} from '../treasury/treasury.types.js';
import { TreasuryEntryModel } from '../treasury/treasury-entry.model.js';
import { cashBoxOf } from '../treasury/treasury.service.js';
import { VisitModel } from '../visits/visit.model.js';
import { getMyStock } from '../inventory/inventory.service.js';
import { AppError } from '../../utils/api-response.js';
import { PaymentMethod } from '../invoices/invoice.types.js';
import { createEntry, cancelEntry } from '../treasury/treasury.service.js';
import { setUserStatus } from './user.service.js';
import { AuditAction, AuditEntity, audit } from '../audit/audit.service.js';
import type { UserDocument } from './user.model.js';
import { CommissionClosingModel } from './commission-closing.model.js';

const round2 = (n: number) => Math.round(n * 100) / 100;
const progress = (value: number, target: number | null | undefined) =>
  target ? Math.round((value / target) * 100) : null;

type Total = { _id: Types.ObjectId | null; total: number };
const byId = (rows: Total[]) => new Map(rows.map((r) => [String(r._id), r.total]));

/** A month (YYYY-MM) or a year (YYYY); neither = this month. */
export type Period = { month?: string; year?: string };

/** The period's key and createdAt range, in the server's time zone. */
function periodRange({ month, year }: Period) {
  const now = new Date();
  if (year) {
    const y = Number(year);
    return {
      period: 'YEAR' as const,
      key: year,
      createdAt: { $gte: new Date(y, 0, 1), $lt: new Date(y + 1, 0, 1) },
    };
  }
  const [y, m] = month ? month.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1];
  return {
    period: 'MONTH' as const,
    key: `${y}-${String(m).padStart(2, '0')}`,
    createdAt: { $gte: new Date(y, m - 1, 1), $lt: new Date(y, m, 1) },
  };
}

/**
 * Each sales rep's month (or year) against their monthly (or yearly) targets, and the commission it earns.
 * Net sales = active invoices − active returns on the rep's invoices.
 * Collected = up-front invoice payments + collections, bounced cheques excluded.
 * Days follow the server's time zone, same as the dashboard.
 */
export async function targetReport(range: Period = {}, repId?: string) {
  const { period, key, createdAt } = periodRange(range);
  const yearly = period === 'YEAR';
  const notBounced = (field: string) => ({
    $cond: [{ $eq: ['$chequeStatus', ChequeStatus.BOUNCED] }, 0, `$${field}`],
  });

  const byRep = repId ? { createdBy: new Types.ObjectId(repId) } : {};

  const [reps, invoices, paid, collections, returns, closingRows] = await Promise.all([
    UserModel.find({ role: UserRole.SALES_REP, ...(repId && { _id: repId }) }).sort({ name: 1 }),
    InvoiceModel.aggregate<Total>([
      { $match: { status: InvoiceStatus.ACTIVE, createdAt, ...byRep } },
      { $group: { _id: '$createdBy', total: { $sum: '$total' } } },
    ]),
    InvoiceModel.aggregate<Total>([
      { $match: { status: InvoiceStatus.ACTIVE, createdAt, ...byRep } },
      { $group: { _id: '$createdBy', total: { $sum: notBounced('paidAmount') } } },
    ]),
    CollectionModel.aggregate<Total>([
      { $match: { status: CollectionStatus.ACTIVE, createdAt, ...byRep } },
      { $group: { _id: '$createdBy', total: { $sum: notBounced('amount') } } },
    ]),
    ReturnModel.aggregate<Total>([
      { $match: { status: ReturnStatus.ACTIVE, createdAt } },
      {
        $lookup: {
          from: InvoiceModel.collection.name,
          localField: 'invoice',
          foreignField: '_id',
          as: 'inv',
          pipeline: [{ $project: { createdBy: 1 } }],
        },
      },
      { $group: { _id: { $first: '$inv.createdBy' }, total: { $sum: '$total' } } },
    ]),
    yearly ? CommissionClosingModel.find({ year: Number(key), ...(repId && { rep: repId }) }).populate('closedBy', 'name').populate('treasuryEntry', 'status').sort({ seq: 1 }) : Promise.resolve([]),
  ]);
  const [salesBy, paidBy, collectedBy, returnsBy] = [invoices, paid, collections, returns].map(
    byId,
  );

  return {
    period,
    key,
    reps: reps
      .map((rep) => {
        const salesGoal = (yearly ? rep.yearlySalesTarget : rep.salesTarget) ?? null;
        const collectionGoal = (yearly ? rep.yearlyCollectionTarget : rep.collectionTarget) ?? null;
        const sales = round2(salesBy.get(rep.id) ?? 0);
        const returned = round2(returnsBy.get(rep.id) ?? 0);
        const netSales = round2(sales - returned);
        const collected = round2((paidBy.get(rep.id) ?? 0) + (collectedBy.get(rep.id) ?? 0));
        const closings = closingRows.filter((c) => String(c.rep) === rep.id).map((c) => ({ id: c.id, netSales: c.netSales, collected: c.collected, salesRate: c.salesRate, collectionRate: c.collectionRate, commission: c.commission, endsService: c.endsService, paid: !!c.treasuryEntry && (c.treasuryEntry as unknown as { status: string }).status !== TreasuryEntryStatus.CANCELLED, closedBy: { id: String((c.closedBy as unknown as { _id: Types.ObjectId })._id), name: (c.closedBy as unknown as { name: string }).name }, closedAt: c.createdAt }));
        const closedSales = round2(closings.reduce((s, c) => s + c.netSales, 0));
        const closedCollected = round2(closings.reduce((s, c) => s + c.collected, 0));
        const commission = round2(closings.reduce((s, c) => s + c.commission, 0));
        return {
          id: rep.id as string,
          name: rep.name,
          isActive: rep.isActive,
          salesTarget: rep.salesTarget ?? null,
          collectionTarget: rep.collectionTarget ?? null,
          yearlySalesTarget: rep.yearlySalesTarget ?? null,
          yearlyCollectionTarget: rep.yearlyCollectionTarget ?? null,
          salesGoal,
          collectionGoal,
          sales,
          returns: returned,
          netSales,
          collected,
          salesProgress: progress(netSales, salesGoal),
          collectionProgress: progress(collected, collectionGoal),
          closings,
          open: { netSales: round2(netSales - closedSales), collected: round2(collected - closedCollected) },
          closingState: closings.some(c => c.endsService || new Date(c.closedAt).getTime() >= new Date(Number(key) + 1, 0, 1).getTime()) ? ((netSales === closedSales && collected === closedCollected) ? 'CLOSED' : 'CHANGED') : (closings.length ? 'CHANGED' : 'OPEN'),
          commission,
        };
      })
      // Stopped reps only show up for periods they worked in.
      .filter((r) => repId || r.isActive || r.sales || r.returns || r.collected || r.closings.length),
  };
}

/**
 * One rep's month (or year): the summary row + the invoices, returns, collections, visits and
 * expenses behind it, plus what the rep holds right now (custody stock and cash box).
 */
export async function repTargetReport(repId: string, range: Period = {}) {
  if (!Types.ObjectId.isValid(repId)) throw new AppError(404, 'Sales rep not found');
  const user = await UserModel.findOne({ _id: repId, role: UserRole.SALES_REP });
  if (!user) throw new AppError(404, 'Sales rep not found');
  const { period, key, createdAt } = periodRange(range);
  const [report, invoices, collections, returns, visits, expenses, stock, cashBox] =
    await Promise.all([
      targetReport(range, repId),
      InvoiceModel.find({ createdBy: repId, status: InvoiceStatus.ACTIVE, createdAt })
        .sort({ createdAt: 1 })
        .select('invoiceNumber customer total paidAmount paymentMethod chequeStatus createdAt')
        .populate({ path: 'customer', select: 'name' }),
      CollectionModel.find({ createdBy: repId, status: CollectionStatus.ACTIVE, createdAt })
        .sort({ createdAt: 1 })
        .select('receiptNumber customer amount paymentMethod chequeNumber chequeStatus createdAt')
        .populate({ path: 'customer', select: 'name' }),
      // Returns count for the rep who made the invoice, not whoever recorded the return.
      ReturnModel.find({ status: ReturnStatus.ACTIVE, createdAt })
        .sort({ createdAt: 1 })
        .select('number invoice customer total createdAt')
        .populate([
          { path: 'invoice', select: 'invoiceNumber createdBy' },
          { path: 'customer', select: 'name' },
        ]),
      VisitModel.find({ salesRep: repId, scheduledAt: createdAt })
        .sort({ scheduledAt: 1 })
        .select('customer purpose status scheduledAt completedAt')
        .populate({ path: 'customer', select: 'name' }),
      TreasuryEntryModel.find({
        rep: repId,
        type: TreasuryEntryType.EXPENSE,
        status: TreasuryEntryStatus.ACTIVE,
        createdAt,
      })
        .sort({ createdAt: 1 })
        .select('number amount category notes depositStatus createdAt'),
      getMyStock(user),
      cashBoxOf(user._id),
    ]);
  const rep = report.reps[0];
  if (!rep) throw new AppError(404, 'Sales rep not found');
  return {
    period,
    key,
    rep,
    invoices,
    collections,
    returns: returns.filter(
      (r) => String((r.invoice as unknown as { createdBy: Types.ObjectId }).createdBy) === repId,
    ),
    visits,
    expenses,
    warehouse: stock.warehouse && { id: stock.warehouse.id as string, name: stock.warehouse.name },
    custody: stock.custody,
    cashBox,
    governorates: user.governorates,
  };
}

export function commissionOf(netSales: number, collected: number, salesRate: number, collectionRate: number) {
  return round2(netSales * salesRate / 100 + collected * collectionRate / 100);
}

export type CloseCommissionInput = { year: number; salesRate: number; collectionRate: number; commission: number; payFrom?: PaymentMethod; endService?: boolean };
export async function closeCommission(repId: string, input: CloseCommissionInput, actor: UserDocument) {
  const now = new Date();
  if (input.year > now.getFullYear()) throw new AppError(400, 'Year has not started');
  if (input.endService && input.year < now.getFullYear()) throw new AppError(400, 'End the service from the current year');
  const report = await targetReport({ year: String(input.year) }, repId);
  const row = report.reps[0];
  if (!row) throw new AppError(404, 'Sales rep not found');
  if (!input.endService && row.open.netSales === 0 && row.open.collected === 0) throw new AppError(400, 'Nothing to close');
  const commission = commissionOf(row.open.netSales, row.open.collected, input.salesRate, input.collectionRate);
  if (commission !== round2(input.commission)) throw new AppError(409, 'Numbers changed, review them again');
  if (input.payFrom && commission <= 0) throw new AppError(400, 'No commission to pay');
  const user = await UserModel.findOne({ _id: repId, role: UserRole.SALES_REP });
  if (!user) throw new AppError(404, 'Sales rep not found');
  if (input.endService) {
    const stock = await getMyStock(user);
    if (stock.custody.some((item) => item.quantity > 0)) throw new AppError(400, 'Rep still holds goods');
    const box = await cashBoxOf(user._id);
    if (box.count || box.expenses) throw new AppError(400, 'Rep still holds money');
  }
  const last = await CommissionClosingModel.findOne({ rep: repId, year: input.year }).sort({ seq: -1 }).select('seq');
  const closing = await CommissionClosingModel.create({ rep: repId, year: input.year, seq: (last?.seq ?? 0) + 1, netSales: row.open.netSales, collected: row.open.collected, salesRate: input.salesRate, collectionRate: input.collectionRate, commission, endsService: !!input.endService, closedBy: actor._id });
  try {
    if (input.payFrom) {
      const entry = await createEntry({ type: TreasuryEntryType.EXPENSE, amount: commission, paymentMethod: input.payFrom, category: 'عمولة مندوب', notes: `عمولة ${user.name} ${input.year}` }, actor);
      closing.treasuryEntry = entry._id;
      await closing.save();
    }
  } catch (error) { await CommissionClosingModel.deleteOne({ _id: closing._id }); throw error; }
  if (input.endService) await setUserStatus(repId, false, actor);
  await audit(actor, AuditAction.CREATE, AuditEntity.COMMISSION, { docId: repId, title: `${input.year}${input.endService ? ' · إنهاء خدمة' : ''}`, party: user, amount: commission });
  return closing;
}
export async function cancelClosing(closingId: string, reason: string, actor: UserDocument) {
  const closing = await CommissionClosingModel.findOneAndDelete({ _id: closingId });
  if (!closing) throw new AppError(404, 'Closing not found');
  if (closing.treasuryEntry) {
    const entry = await TreasuryEntryModel.findById(closing.treasuryEntry).select('status');
    if (entry?.status === TreasuryEntryStatus.ACTIVE) await cancelEntry(String(closing.treasuryEntry), reason, actor);
  }
  const user = await UserModel.findById(closing.rep);
  await audit(actor, AuditAction.CANCEL, AuditEntity.COMMISSION, { docId: closing.rep, title: String(closing.year), party: user, amount: closing.commission, reason });
  return { id: closing.id };
}
