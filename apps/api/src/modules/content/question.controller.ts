import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { questionListQuerySchema, saveQuestionSchema, type QuestionItem } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { CurrentActor, ReqMeta, RequirePermission } from '../../common/decorators';
import { parse } from '../../common/zod';
import { QuestionService } from './question.service';

const uuid = new ParseUUIDPipe();

/** Question bank (spec 5.1). Authors only: these responses hold correct answers. */
@RequirePermission('content:manage')
@Controller('questions')
export class QuestionController {
  constructor(private readonly questions: QuestionService) {}

  @Get()
  list(@CurrentActor() actor: Actor, @Query() raw: unknown): Promise<QuestionItem[]> {
    return this.questions.list(actor, parse(questionListQuerySchema, raw));
  }

  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id', uuid) id: string): Promise<QuestionItem> {
    return this.questions.get(actor, id);
  }

  @Post()
  create(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Body() body: unknown): Promise<QuestionItem> {
    return this.questions.create(actor, meta, parse(saveQuestionSchema, body));
  }

  @Put(':id')
  update(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string, @Body() body: unknown): Promise<QuestionItem> {
    return this.questions.update(actor, meta, id, parse(saveQuestionSchema, body));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@CurrentActor() actor: Actor, @ReqMeta() meta: RequestMeta, @Param('id', uuid) id: string): Promise<void> {
    return this.questions.remove(actor, meta, id);
  }
}
