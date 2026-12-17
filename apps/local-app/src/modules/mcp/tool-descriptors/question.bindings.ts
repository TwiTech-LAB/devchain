import {
  handleAskUser,
  handleQuestionResolve,
  handleQuestionStatus,
  type QuestionToolContext,
} from '../services/handlers/question-tools';
import { defineToolGroup } from './binding-types';

export const questionBindings = defineToolGroup<QuestionToolContext>(
  ({ questionsService, terminals, resolveSessionContext }) => ({
    questionsService,
    terminals,
    resolveSessionContext,
  }),
  [
    ['devchain_ask_user', handleAskUser],
    ['devchain_question_status', handleQuestionStatus],
    ['devchain_question_resolve', handleQuestionResolve],
  ],
);
