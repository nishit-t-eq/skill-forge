import { Controller, Get, Param, ParseUUIDPipe, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { sendPdf } from '../../common/pdf/pdf-sheet';
import { TranscriptService } from './transcript.service';

/** A person's training transcript as a PDF (spec 10.3). */
@Controller()
export class TranscriptController {
  constructor(private readonly transcripts: TranscriptService) {}

  @RequirePermission('learning:self')
  @Get('my/transcript/pdf')
  async mine(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Res() res: Response): Promise<void> {
    sendPdf(res, await this.transcripts.mine(actor, meta));
  }

  /** People in the viewer's scope, as in the reports; anyone else is not found. */
  @RequirePermission('report:export')
  @Get('people/:id/transcript/pdf')
  async forPerson(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', new ParseUUIDPipe()) id: string, @Res() res: Response): Promise<void> {
    sendPdf(res, await this.transcripts.forPerson(actor, meta, id));
  }
}
