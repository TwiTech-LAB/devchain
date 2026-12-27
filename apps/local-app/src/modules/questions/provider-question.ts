import type { LiveQuestion, QuestionAction } from '@devchain/shared';
import { ValidationError } from '../../common/errors/error-types';
import type { ProviderAnswers } from '../hooks/dtos/ask-user-question.dto';
import type {
  PendingAskUserQuestionEntry as Picker,
  ProviderQuestionEntry,
} from '../hooks/services/pending-ask-user-question.service';

/** Reserved for a confirmed answer in the terminal. */
export const TERMINAL_KEY = 'terminal';

type Answer = Extract<QuestionAction, { action: 'answer' }>;
type Parts = Extract<Answer, { parts: unknown }>['parts'];
function answerText(value: string): string {
  if (!value.trim() || /\p{Cc}/u.test(value.replace(/[\n\t]/g, '')))
    throw new ValidationError('Invalid answer text');
  return value;
}

export type PickerReply = { action: 'skip' } | { action: 'submit'; selection: number[][] };

export function optionId(index: number): string {
  return String(index + 1);
}

export function phoneParts(entry: Picker, reply: PickerReply): Parts {
  return reply.action === 'skip'
    ? entry.questions.map(() => ({ text: 'Skip (no preference)' }))
    : reply.selection.map((indexes) => ({ choiceIds: indexes.map(optionId) }));
}

function answerParts(input: Answer): Parts {
  if ('parts' in input) return input.parts;
  return ['choiceId' in input ? { choiceIds: [input.choiceId] } : { text: input.text }];
}

function resolveParts(entry: ProviderQuestionEntry, parts: Parts): string[][] {
  const fields = entry.provider === 'claude' ? entry.questions : entry.question.parts;
  if (!parts.length || parts.length !== fields.length)
    throw new ValidationError('Incomplete selection');
  return fields.map(({ multiSelect, options }, i) => {
    const part = parts[i];
    if ('text' in part) return [answerText(part.text)];
    const ids = part.choiceIds;
    if (!ids.length || (!multiSelect && ids.length !== 1) || new Set(ids).size !== ids.length)
      throw new ValidationError('Invalid selection');
    return ids.map((id) => {
      const option = options.find((_, index) => optionId(index) === id);
      if (!option) throw new ValidationError('Unknown choice');
      return answerText(option.label);
    });
  });
}

function labels(parts: string[][]): string[] {
  return parts.map((values) => (values.length ? values.join(', ') : 'not answered'));
}

function formatParts(entry: ProviderQuestionEntry, values: string[]): string {
  const fields = entry.provider === 'claude' ? entry.questions : entry.question.parts;
  return fields
    .map(({ header }, i) => (header ? header + ' → ' + values[i] : values[i]))
    .join('; ');
}

export function legacyReplyText(entry: Picker, reply: PickerReply): string {
  if (reply.action === 'skip') return 'Skip (no preference)';
  const text = formatParts(entry, labels(resolveParts(entry, phoneParts(entry, reply))));
  if (/\p{Cc}/u.test(text)) throw new ValidationError('Answer this question in the terminal');
  return text;
}

export function providerAnswers(entry: ProviderQuestionEntry, input: Answer): ProviderAnswers {
  const resolved = resolveParts(entry, answerParts(input));
  if (entry.provider !== 'claude') return resolved;
  const values = labels(resolved);
  const result = Object.fromEntries(
    entry.questions.map(({ question }, i) => [question, values[i]]),
  );
  if (Object.keys(result).length !== values.length) throw new ValidationError('Ambiguous question');
  return result;
}

export function providerResult(
  entry: ProviderQuestionEntry,
  receipt: ProviderAnswers,
  responder: NonNullable<LiveQuestion['result']>['responder'] = 'User',
  actionKey = TERMINAL_KEY,
  choiceId: string | null = null,
): NonNullable<LiveQuestion['result']> {
  const keys =
    entry.provider === 'claude'
      ? entry.questions.map((q) => q.question)
      : entry.question.parts.map((q) => q.text);
  const values = Array.isArray(receipt) ? labels(receipt) : keys.map((key) => receipt[key]);
  const text = values.length === 1 ? values[0] : formatParts(entry, values);
  return {
    responder,
    actionKey,
    choiceId,
    text,
    ...(new Set(keys).size === keys.length && {
      answers: Object.fromEntries(keys.map((key, i) => [key, values[i]])),
    }),
  };
}
