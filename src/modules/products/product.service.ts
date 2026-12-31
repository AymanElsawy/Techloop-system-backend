import type { HydratedDocument, QueryFilter } from 'mongoose';
import { ProductModel, type Product } from './product.model.js';
import type {
  CreateProductInput,
  ListProductsFilters,
  UpdateProductInput,
} from './product.validation.js';
import type { UserDocument } from '../users/user.model.js';
import { UserRole } from '../users/user.types.js';
import { AppError } from '../../utils/api-response.js';
import {
  findActiveWarehouse,
  neededByProduct,
  receiveStock,
  totalsByProduct,
} from '../inventory/inventory.service.js';
import { findActiveSupplier } from '../suppliers/supplier.service.js';
import { InvoiceModel } from '../invoices/invoice.model.js';
import { MovementModel, StockModel } from '../inventory/inventory.model.js';
import { AuditAction, AuditEntity, audit } from '../audit/audit.service.js';

const isManager = (actor: UserDocument) =>
  actor.role === UserRole.OWNER || actor.role === UserRole.ADMIN;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `supplierId` -> `supplier` (must be an active supplier; null clears it). */
async function withSupplier<T extends { supplierId?: string | null }>({ supplierId, ...rest }: T) {
  if (supplierId === undefined) return rest;
  return { ...rest, supplier: supplierId && (await findActiveSupplier(supplierId))._id };
}

/** With `stock`, the new product is received right away (same as a warehouse receipt). */
export async function createProduct({ stock, ...input }: CreateProductInput, actor: UserDocument) {
  if (stock) {
    if (!input.supplierId) throw new AppError(400, 'Supplier is required to receive stock');
    await findActiveWarehouse(stock.warehouseId); // fail before creating the product
  }
  let product = await ProductModel.create(await withSupplier(input));
  if (stock) {
    const { warehouseId, paidAmount, ...item } = stock;
    await receiveStock(
      warehouseId,
      {
        supplierId: input.supplierId!,
        items: [{ productId: product.id, ...item }],
        paidAmount,
        notes: null,
      },
      actor,
    );
    product = (await ProductModel.findById(product._id))!; // receipt set its costs
  }
  return (await withQuantity([product], actor))[0];
}

const COST_FIELDS = ['avgCost', 'lastCost', 'lastSupplier', 'lastPurchaseAt', 'supplier'] as const;

/**
 * Adds `quantity` (total stock across every warehouse and rep custody) and `needed` (what short
 * invoices still miss of it). Managers also get the
 * purchase costs with the main / last supplier's name; reps never see them.
 */
async function withQuantity(products: HydratedDocument<Product>[], actor: UserDocument) {
  const manager = isManager(actor);
  if (manager)
    await ProductModel.populate(products, [
      { path: 'lastSupplier', select: 'name' },
      { path: 'supplier', select: 'name' },
    ]);
  const [totals, needed] = await Promise.all([
    totalsByProduct(products.map((p) => p._id)),
    neededByProduct(),
  ]);
  return products.map((p) => {
    const json: Record<string, unknown> = {
      ...p.toJSON(),
      quantity: totals.get(p.id as string) ?? 0,
      needed: needed.get(p.id as string) ?? 0,
    };
    if (!manager) for (const f of COST_FIELDS) delete json[f];
    return json as Product & { id: string; quantity: number };
  });
}

/** Sales reps only ever see active products. */
export async function listProducts(
  { search, unit, active, lowStock }: ListProductsFilters,
  actor: UserDocument,
) {
  const filters: QueryFilter<Product>[] = [];
  if (!isManager(actor)) filters.push({ isActive: true });
  else if (active !== undefined) filters.push({ isActive: active });
  if (unit) filters.push({ unit });
  if (lowStock) filters.push({ minQuantity: { $ne: null } });
  if (search) {
    const pattern = new RegExp(escapeRegex(search), 'i');
    filters.push({ $or: [{ name: pattern }, { code: pattern }, { manufacturer: pattern }] });
  }
  const products = await ProductModel.find(filters.length ? { $and: filters } : {}).sort({
    name: 1,
  });
  const list = await withQuantity(products, actor);
  return lowStock ? list.filter((p) => p.quantity <= (p.minQuantity as number)) : list;
}

async function findProduct(id: string, actor: UserDocument) {
  const product = await ProductModel.findOne({
    _id: id,
    ...(!isManager(actor) && { isActive: true }),
  });
  if (!product) throw new AppError(404, 'Product not found');
  return product;
}

export async function getProductById(id: string, actor: UserDocument) {
  return (await withQuantity([await findProduct(id, actor)], actor))[0];
}

export async function updateProduct(id: string, input: UpdateProductInput, actor: UserDocument) {
  const product = await findProduct(id, actor);
  const before = product.toObject();
  product.set(await withSupplier(input));
  await product.save();
  await audit(actor, AuditAction.UPDATE, AuditEntity.PRODUCT, {
    docId: product.id,
    title: product.name,
    before,
    after: product.toObject(),
  });
  return (await withQuantity([product], actor))[0];
}

/** Only a product that was never received, moved or sold; anything with history gets deactivated instead. */
export async function deleteProduct(id: string, actor: UserDocument) {
  const product = await findProduct(id, actor);
  const used =
    (await MovementModel.exists({ 'items.product': product._id })) ||
    (await InvoiceModel.exists({ 'items.product': product._id })) ||
    (await StockModel.exists({ product: product._id, quantity: { $gt: 0 } }));
  if (used) throw new AppError(409, 'Product has stock or history; deactivate it instead');
  await StockModel.deleteMany({ product: product._id });
  await product.deleteOne();
  await audit(actor, AuditAction.DELETE, AuditEntity.PRODUCT, {
    docId: product.id,
    title: product.name,
  });
}
