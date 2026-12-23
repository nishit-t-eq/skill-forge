import { Module } from '@nestjs/common';
import { LearningModule } from '../learning/learning.module';
import { AssignmentActionsController } from './assignment-actions.controller';
import { AssignmentActionsService } from './assignment-actions.service';
import { AssignmentService } from './assignment.service';
import { DeliveryController } from './delivery.controller';

@Module({
  imports: [LearningModule],
  controllers: [DeliveryController, AssignmentActionsController],
  providers: [AssignmentService, AssignmentActionsService],
  exports: [AssignmentActionsService],
})
export class DeliveryModule {}
