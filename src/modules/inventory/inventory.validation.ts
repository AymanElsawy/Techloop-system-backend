import { z } from 'zod';
import { MovementType } from './inventory.types.js';
import { ProductUnit } from '../products/product.types.js';

export const objectId = z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid id');

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v === '' ? null : v));

export const createWarehouseSchema = z.object({
  name: z.string().trim().min(2).max(80),
  notes: optionalText(500),
});

export const updateWarehouseSchema = createWarehouseSchema
  .extend({ isActive: z.boolean() })
  .partial();

export const itemsSchema = z
  .array(z.object({ productId: objectId, quantity: z.number().int().positive() }))
  .min(1)
  .refine(
    (items) => new Set(items.map((i) => i.productId)).size === items.length,
    'Duplicate product',
  );

// A receipt comes from a supplier and records the purchase price, which feeds the product's costs.
export const receiveSchema = z.object({
  supplierId: objectId,
  items: z
    .array(
      z.object({
        productId: objectId,
        quantity: z.number().int().positive(),
        unitCost: z.number().nonnegative(),
      }),
    )
    .min(1)
    .refine(
      (items) => new Set(items.map((i) => i.productId)).size === items.length,
      'Duplicate product',
    ),
  // What's actually paid to the supplier now; the rest becomes debt. Defaults to fully paid.
  paidAmount: z.number().nonnegative().optional(),
  notes: optionalText(500),
});

// مرتجع للمورد: the server prices each line at the last price bought from that supplier.
export const supplierReturnSchema = z.object({
  supplierId: objectId,
  items: itemsSchema,
  notes: optionalText(500),
});

export const cancelSupplierReturnSchema = z.object({ reason: z.string().trim().min(3).max(500) });

/** Groups purchase lines / payments by supplier: its id, or its name (any case) when new. */
export const supplierKey = (s: {
  supplierId?: string;
  newSupplier?: { name: string };
  supplierName?: string;
}) => s.supplierId ?? `new:${(s.newSupplier?.name ?? s.supplierName ?? '').trim().toLowerCase()}`;

// فاتورة شراء: lines may be new products and may come from several suppliers.
export const purchaseSchema = z.object({
  items: z
    .array(
      z
        .object({
          productId: objectId.optional(),
          // A product not in the system yet; created with this supplier as its main one.
          newProduct: z
            .object({
              name: z.string().trim().min(2).max(120),
              price: z.number().nonnegative(), // سعر البيع
              unit: z.enum(ProductUnit).nullish(),
            })
            .optional(),
          supplierId: objectId.optional(),
          // A supplier typed by name: an existing one with that name (any case) is used, else created.
          newSupplier: z.object({ name: z.string().trim().min(2).max(120) }).optional(),
          quantity: z.number().int().positive(),
          unitCost: z.number().nonnegative(),
        })
        .refine((i) => !i.productId !== !i.newProduct, 'Pick a product or add a new one')
        .refine((i) => !i.supplierId !== !i.newSupplier, 'Pick a supplier or add a new one'),
    )
    .min(1)
    .refine((items) => {
      const keys = items.flatMap((i) => (i.productId ? [`${i.productId}:${supplierKey(i)}`] : []));
      return new Set(keys).size === keys.length;
    }, 'Duplicate product'),
  // Paid now per supplier (by id, or by name for a new one); a supplier left out is paid in full.
  payments: z
    .array(
      z.object({
        supplierId: objectId.optional(),
        supplierName: z.string().trim().max(120).optional(),
        paidAmount: z.number().nonnegative(),
      }),
    )
    .optional(),
  notes: optionalText(500),
});

export const transferSchema = z.object({
  repId: objectId,
  items: itemsSchema,
  notes: optionalText(500),
});

// جرد: the quantity actually counted; the server records the difference.
export const adjustSchema = z.object({
  // Present = counting this rep's custody; absent = counting the warehouse.
  repId: objectId.optional(),
  items: z
    .array(z.object({ productId: objectId, counted: z.number().int().nonnegative() }))
    .min(1)
    .refine(
      (items) => new Set(items.map((i) => i.productId)).size === items.length,
      'Duplicate product',
    ),
  reason: z.string().trim().min(3).max(500),
});

export const warehouseTransferSchema = z.object({
  toWarehouseId: objectId,
  items: itemsSchema,
  notes: optionalText(500),
});

export const listMovementsSchema = z.object({
  warehouseId: objectId.optional(),
  repId: objectId.optional(),
  type: z.enum(MovementType).optional(),
  supplierId: objectId.optional(),
  productId: objectId.optional(),
});

export type StockItemInput = z.infer<typeof itemsSchema>;
export type CreateWarehouseInput = z.infer<typeof createWarehouseSchema>;
export type UpdateWarehouseInput = z.infer<typeof updateWarehouseSchema>;
export type ReceiveInput = z.infer<typeof receiveSchema>;
export type PurchaseInput = z.infer<typeof purchaseSchema>;
export type SupplierReturnInput = z.infer<typeof supplierReturnSchema>;
export type TransferInput = z.infer<typeof transferSchema>;
export type AdjustInput = z.infer<typeof adjustSchema>;
export type WarehouseTransferInput = z.infer<typeof warehouseTransferSchema>;
export type ListMovementsFilters = z.infer<typeof listMovementsSchema>;
