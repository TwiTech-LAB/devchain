import type { PromptSource, OpenPromptReader } from './types';
import { devinReader } from './devin';
import { codexReader } from './codex';
import { copilotReader } from './copilot';
import { antigravityReader } from './antigravity';
import { opencodeReader } from './opencode';

export const PROMPT_READERS = {
  agy: antigravityReader,
  codex: codexReader,
  devin: devinReader,
  opencode: opencodeReader,
  copilot: copilotReader,
} satisfies Record<string, (source: PromptSource) => OpenPromptReader>;

export type LogProvider = keyof typeof PROMPT_READERS;
