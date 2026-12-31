import { Schema, Types, model, type InferSchemaType } from 'mongoose';
const schema = new Schema({
  rep: { type: Types.ObjectId, ref: 'User', required: true }, year: { type: Number, required: true }, seq: { type: Number, required: true },
  netSales: { type: Number, required: true }, collected: { type: Number, required: true }, salesRate: { type: Number, required: true }, collectionRate: { type: Number, required: true }, commission: { type: Number, required: true }, endsService: { type: Boolean, default: false }, treasuryEntry: { type: Types.ObjectId, ref: 'TreasuryEntry', default: null }, closedBy: { type: Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });
schema.index({ rep: 1, year: 1, seq: 1 }, { unique: true });
export type CommissionClosing = InferSchemaType<typeof schema>;
export const CommissionClosingModel = model('CommissionClosing', schema);
