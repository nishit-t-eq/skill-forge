import { Module } from '@nestjs/common';
import { AssignmentService } from './assignment.service';
import { DeliveryController } from './delivery.controller';

@Module({ controllers: [DeliveryController], providers: [AssignmentService] })
export class DeliveryModule {}
