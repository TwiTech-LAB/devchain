import { useId, type ReactNode, type ChangeEvent } from 'react';
import type { LiveQuestion } from '@devchain/shared';
import type { AnswerParts } from './context';

type Part = NonNullable<LiveQuestion['parts']>[number];
type Answer = AnswerParts[number];

function AnswerField({
  part,
  value,
  change,
}: {
  part: Part;
  value: Answer;
  change: (answer: Answer) => void;
}) {
  const name = useId();
  const selected = 'choiceIds' in value ? value.choiceIds : [];
  const choose = ({ currentTarget }: ChangeEvent<HTMLInputElement>) => {
    const id = currentTarget.value;
    const choiceIds = part.multiSelect
      ? currentTarget.checked
        ? [...selected, id]
        : selected.filter((item) => item !== id)
      : [id];
    change({ choiceIds });
  };
  const write = ({ currentTarget }: ChangeEvent<HTMLTextAreaElement>) =>
    change({ text: currentTarget.value });
  return (
    <fieldset className="mb-3 min-w-0 space-y-2">
      <legend className="whitespace-pre-wrap font-semibold">
        {part.header && <span className="block text-xs text-muted-foreground">{part.header}</span>}
        {part.text}
      </legend>
      {part.multiSelect && <p className="text-xs text-muted-foreground">Select all that apply</p>}
      {part.options.map((option) => (
        <label
          key={option.id}
          className="flex cursor-pointer items-start gap-2 rounded-lg border p-2 text-xs hover:bg-accent"
        >
          <input
            type={part.multiSelect ? 'checkbox' : 'radio'}
            name={name}
            value={option.id}
            checked={selected.includes(option.id)}
            onChange={choose}
          />
          <span className="min-w-0 whitespace-pre-wrap">
            {option.label}
            {option.description && (
              <span className="block text-muted-foreground">{option.description}</span>
            )}
          </span>
        </label>
      ))}
      <label className="block text-xs">
        Or in your own words
        <textarea
          rows={2}
          maxLength={8000}
          className="mt-1 block w-full resize-y rounded border bg-background p-2"
          value={'text' in value ? value.text : ''}
          onChange={write}
        />
      </label>
    </fieldset>
  );
}

export function ProviderAnswer({
  parts,
  answers = parts.map(() => ({ choiceIds: [] })),
  change,
  send,
  children,
}: {
  parts: Part[];
  answers?: AnswerParts;
  change: (answers: AnswerParts) => void;
  send: (answers: AnswerParts) => void;
  children: ReactNode;
}) {
  const complete = answers.every((answer) =>
    'text' in answer
      ? answer.text.trim() && !/\p{Cc}/u.test(answer.text.replace(/[\n\t]/g, ''))
      : answer.choiceIds.length > 0,
  );
  return (
    <>
      <div>
        {parts.map((part, index) => (
          <AnswerField
            key={index}
            part={part}
            value={answers[index]}
            change={(answer) => change(answers.map((item, i) => (i === index ? answer : item)))}
          />
        ))}
      </div>
      {children}
      <div className="sticky bottom-0 bg-popover py-1">
        <button
          type="button"
          className="w-full rounded bg-primary px-2 py-1.5 text-xs font-semibold text-primary-foreground disabled:opacity-60"
          disabled={!complete}
          onClick={() => send(answers)}
        >
          Send answer
        </button>
      </div>
    </>
  );
}
