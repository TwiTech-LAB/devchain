import { Injectable } from '@nestjs/common';
import { toolActivityTitle, type TurnStep } from '../../session-reader/adapters/utils/turn-steps';

@Injectable()
export class SessionStepStore {
  private readonly bySession = new Map<
    string,
    { steps: readonly TurnStep[]; title: string | null }
  >();

  replace(sessionId: string, steps: readonly TurnStep[], title?: string | null): void {
    if (steps.length === 0 && !title) {
      this.clear(sessionId);
      return;
    }
    // An explicit null clears the title even when an older tool is still cached.
    this.bySession.set(sessionId, {
      steps: [...steps],
      title: title === undefined ? toolActivityTitle(steps[0].label) : title,
    });
  }

  get(sessionId: string): readonly TurnStep[] {
    return this.bySession.get(sessionId)?.steps ?? [];
  }

  getActivityTitle(sessionId: string): string | null {
    return this.bySession.get(sessionId)?.title ?? null;
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
  }
}
