import { Module } from '@nestjs/common';
import { PaymentsModule } from 'src/payments/payments.module';
import { EarningsController } from './earnings.controller';
import { EarningsService } from './earnings.service';

@Module({
  imports: [PaymentsModule],
  controllers: [EarningsController],
  providers: [EarningsService],
})
export class EarningsModule {}
