import { Controller, Get, Param } from '@nestjs/common';
import { EarningsService } from './earnings.service';

@Controller('earnings')
export class EarningsController {
  constructor(private readonly earningsService: EarningsService) {}

  @Get('/:clientPageId')
  getClientPageEarnings(@Param('clientPageId') clientPageId: string) {
    return this.earningsService.getClientPageEarnings(clientPageId);
  }
}
