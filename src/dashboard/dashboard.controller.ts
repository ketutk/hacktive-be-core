import { Request, Response } from 'express';
import { sendSuccess } from '../../lib/response';
import { OverviewQueryDTO } from './dashboard.model';
import { dashboardService, DashboardService } from './dashboard.service';

/** Operational dashboard (batch overview, biller health, incident) for every admin role. */
export class DashboardController {
  constructor(private readonly service: DashboardService = dashboardService) {}

  getOverview = async (req: Request, res: Response): Promise<void> => {
    const data = await this.service.getOverview(req.query as unknown as OverviewQueryDTO);
    sendSuccess(res, 200, 'Dashboard overview retrieved', data);
  };

  getBillerHealth = async (_req: Request, res: Response): Promise<void> => {
    const data = await this.service.getBillerHealth();
    sendSuccess(res, 200, 'Biller health retrieved', data);
  };

  getIncident = async (req: Request, res: Response): Promise<void> => {
    const data = await this.service.getIncident(Number(req.params.billerId));
    sendSuccess(res, 200, 'Biller incident retrieved', data);
  };
}
