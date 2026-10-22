import type { Request, Response } from 'express';
import * as inventoryService from './inventory.service.js';
import {
  adjustSchema,
  cancelSupplierReturnSchema,
  createWarehouseSchema,
  listMovementsSchema,
  purchaseSchema,
  receiveSchema,
  supplierReturnSchema,
  transferSchema,
  updateWarehouseSchema,
  warehouseTransferSchema,
} from './inventory.validation.js';
import { ok } from '../../utils/api-response.js';
import { sendList } from '../../utils/paginate.js';

type IdParams = { id: string };

export async function listWarehouses(req: Request, res: Response) {
  ok(res, await inventoryService.listWarehouses(req.user!));
}

export async function createWarehouse(req: Request, res: Response) {
  ok(res, await inventoryService.createWarehouse(createWarehouseSchema.parse(req.body)), 201);
}

export async function getWarehouse(req: Request<IdParams>, res: Response) {
  ok(res, await inventoryService.getWarehouseDetails(req.params.id, req.user!));
}

export async function updateWarehouse(req: Request<IdParams>, res: Response) {
  const input = updateWarehouseSchema.parse(req.body);
  ok(res, await inventoryService.updateWarehouse(req.params.id, input));
}

export async function receive(req: Request<IdParams>, res: Response) {
  const input = receiveSchema.parse(req.body);
  ok(res, await inventoryService.receiveStock(req.params.id, input, req.user!), 201);
}

export async function purchase(req: Request<IdParams>, res: Response) {
  const input = purchaseSchema.parse(req.body);
  ok(res, await inventoryService.purchase(req.params.id, input, req.user!), 201);
}

export async function supplierReturn(req: Request<IdParams>, res: Response) {
  const input = supplierReturnSchema.parse(req.body);
  ok(res, await inventoryService.returnToSupplier(req.params.id, input, req.user!), 201);
}

export async function cancelSupplierReturn(req: Request<IdParams>, res: Response) {
  const { reason } = cancelSupplierReturnSchema.parse(req.body);
  ok(res, await inventoryService.cancelSupplierReturn(req.params.id, reason, req.user!));
}

export async function issue(req: Request<IdParams>, res: Response) {
  const input = transferSchema.parse(req.body);
  ok(res, await inventoryService.issueToRep(req.params.id, input, req.user!), 201);
}

export async function returnStock(req: Request<IdParams>, res: Response) {
  const input = transferSchema.parse(req.body);
  ok(res, await inventoryService.returnFromRep(req.params.id, input, req.user!), 201);
}

export async function listMovements(req: Request, res: Response) {
  const filters = listMovementsSchema.parse(req.query);
  await sendList(res, req.query, inventoryService.listMovements(filters, req.user!));
}

export async function myStock(req: Request, res: Response) {
  ok(res, await inventoryService.getMyStock(req.user!));
}

export async function getMovement(req: Request<{ id: string }>, res: Response) {
  ok(res, await inventoryService.getMovement(req.params.id, req.user!));
}

export async function adjust(req: Request<IdParams>, res: Response) {
  const input = adjustSchema.parse(req.body);
  ok(res, await inventoryService.adjustStock(req.params.id, input, req.user!), 201);
}

export async function transfer(req: Request<IdParams>, res: Response) {
  const input = warehouseTransferSchema.parse(req.body);
  ok(res, await inventoryService.transferStock(req.params.id, input, req.user!), 201);
}
