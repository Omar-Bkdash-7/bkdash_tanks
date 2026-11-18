import {
  parseProductionFuelReportMessage,
  parseProductionOutputReportMessage,
  parseProductionWasteReportMessage,
  type ProductionFuelReportResponse,
  type ProductionOutputReportResponse,
  type ProductionWasteReportResponse,
} from '@bkdash/contracts';
import type { ProductionReportsService } from '../reports/production-reports.service.js';

/** The three read-only reports, one payload each (M3.7). */
export class ReportsRpcHandlers {
  constructor(private readonly reports: ProductionReportsService) {}

  async handleWaste(raw: unknown): Promise<ProductionWasteReportResponse> {
    return this.reports.waste(parseProductionWasteReportMessage(raw));
  }

  async handleOutput(raw: unknown): Promise<ProductionOutputReportResponse> {
    return this.reports.output(parseProductionOutputReportMessage(raw));
  }

  async handleFuel(raw: unknown): Promise<ProductionFuelReportResponse> {
    return this.reports.fuel(parseProductionFuelReportMessage(raw));
  }
}
