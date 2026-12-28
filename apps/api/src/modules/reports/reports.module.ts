import { Module } from '@nestjs/common';
import { CertificatesModule } from '../certificates/certificates.module';
import { MatrixModule } from '../matrix/matrix.module';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { TranscriptController } from './transcript.controller';
import { TranscriptService } from './transcript.service';

@Module({ imports: [MatrixModule, CertificatesModule], controllers: [ReportsController, TranscriptController], providers: [ReportsService, TranscriptService] })
export class ReportsModule {}
