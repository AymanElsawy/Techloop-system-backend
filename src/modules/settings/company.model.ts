import { Schema, model } from 'mongoose';

/** Tabs the company can switch off (الإعدادات). The rest are always there: sales, stock and access depend on them. */
export enum HideableTab {
  VISITS = 'visits',
  SUPPLIERS = 'suppliers',
  DOCUMENTS = 'documents',
  TREASURY = 'treasury',
  REPORTS = 'reports',
  REPS = 'reps', // المناديب: everything about reps in every screen, not only the tab
}

/** Company details printed on every document, and the tabs it hides. One document, key 'company'. */
export const CompanyModel = model(
  'CompanySettings',
  new Schema(
    {
      key: { type: String, default: 'company', unique: true },
      name: { type: String, default: 'اسم الشركة' },
      phone: { type: String, default: null },
      address: { type: String, default: null },
      taxNumber: { type: String, default: null }, // الرقم الضريبي
      commercialRegister: { type: String, default: null }, // السجل التجاري
      footer: { type: String, default: null }, // printed at the bottom of every document
      logo: { type: String, default: null }, // data URL (PNG/JPEG), printed in the header
      hiddenTabs: { type: [{ type: String, enum: Object.values(HideableTab) }], default: [] },
    },
    {
      timestamps: true,
      toJSON: {
        transform: (_doc, ret: Record<string, unknown>) => {
          delete ret._id;
          delete ret.__v;
          delete ret.key;
          return ret;
        },
      },
    },
  ),
);

export async function getHiddenTabs(): Promise<HideableTab[]> {
  const company = await CompanyModel.findOne({ key: 'company' }).select('hiddenTabs');
  return [...(company?.hiddenTabs ?? [])] as HideableTab[];
}
