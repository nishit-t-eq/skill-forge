import { Module } from '@nestjs/common';
import { MatrixController } from './matrix.controller';
import { MatrixService } from './matrix.service';
import { ResourceSyncService } from './resource-sync.service';

@Module({ controllers: [MatrixController], providers: [MatrixService, ResourceSyncService], exports: [MatrixService, ResourceSyncService] })
export class MatrixModule {}
