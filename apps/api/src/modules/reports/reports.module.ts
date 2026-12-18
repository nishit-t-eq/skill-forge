import { Module } from '@nestjs/common';
import { CertificatesModule } from '../certificates/certificates.module';
import { MatrixModule } from '../matrix/matrix.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({ imports: [MatrixModule, CertificatesModule], controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
