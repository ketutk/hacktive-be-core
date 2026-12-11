import { Request, Response } from 'express';
import { sendPaginated, sendSuccess } from '../../lib/response';
import { AdminListBillersQueryDTO, CustomerListBillersQueryDTO } from './billers.model';
import { BillersService } from './billers.service';

export class BillersController {
  constructor(private readonly billersService = new BillersService()) {}

  listCustomerBillers = async (req: Request, res: Response): Promise<void> => {
    const query = req.query as unknown as CustomerListBillersQueryDTO;
    const result = await this.billersService.listCustomerBillers(query);
    sendPaginated(res, 200, 'Biller catalog retrieved', result.items, result.meta);
  };

  getCustomerBillerById = async (req: Request, res: Response): Promise<void> => {
    const billerId = Number(req.params.billerId);
    const biller = await this.billersService.getCustomerBillerById(billerId);
    sendSuccess(res, 200, 'Biller details retrieved', biller);
  };

  inquiryBill = async (req: Request, res: Response): Promise<void> => {
    const billerId = Number(req.params.billerId);
    const inquiry = await this.billersService.inquiryBill(billerId, req.body.customerRefNumber);
    sendSuccess(res, 200, 'Bill inquiry succeeded', inquiry);
  };

  listAdminBillers = async (req: Request, res: Response): Promise<void> => {
    const query = req.query as unknown as AdminListBillersQueryDTO;
    const result = await this.billersService.listAdminBillers(query);
    sendPaginated(res, 200, 'Admin billers retrieved', result.items, result.meta);
  };

  createBiller = async (req: Request, res: Response): Promise<void> => {
    const created = await this.billersService.createBiller(req.body);
    sendSuccess(res, 201, 'Biller created', created);
  };

  updateBiller = async (req: Request, res: Response): Promise<void> => {
    const billerId = Number(req.params.billerId);
    const updated = await this.billersService.updateBiller(billerId, req.body);
    sendSuccess(res, 200, 'Biller updated', updated);
  };

  updateBillerStatus = async (req: Request, res: Response): Promise<void> => {
    const billerId = Number(req.params.billerId);
    const updated = await this.billersService.updateBillerStatus(billerId, req.body);
    sendSuccess(res, 200, 'Biller status updated', updated);
  };

  softDeleteBiller = async (req: Request, res: Response): Promise<void> => {
    const billerId = Number(req.params.billerId);
    const deleted = await this.billersService.softDeleteBiller(billerId);
    sendSuccess(res, 200, 'Biller deactivated', deleted);
  };
}
