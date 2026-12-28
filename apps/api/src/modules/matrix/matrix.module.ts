import { Module } from '@nestjs/common';
import { ReviewModule } from '../review/review.module';
import { MatrixPeopleFilter } from './matrix-people-filter';
import { MatrixViewsService } from './matrix-views.service';
import { MatrixWorkData } from './matrix-work-data';
import { MatrixController } from './matrix.controller';
import { MatrixService } from './matrix.service';
import { ResourceSyncService } from './resource-sync.service';

@Module({
  imports: [ReviewModule],
  controllers: [MatrixController],
  providers: [MatrixService, MatrixViewsService, MatrixPeopleFilter, MatrixWorkData, ResourceSyncService],
  exports: [MatrixService, MatrixPeopleFilter, ResourceSyncService],
})
export class MatrixModule {}
