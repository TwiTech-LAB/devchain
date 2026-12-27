import { AppError } from '../../../../common/errors/error-types';

/** tmux gave no clear answer, so the caller must not act as if the session were gone. */
export class TerminalCheckFailedError extends AppError {
  constructor() {
    super(
      'DevChain got no clear answer from tmux about this session, so it changed nothing. ' +
        'Try again. If this continues, check tmux on the computer that runs the agent.',
      'TERMINAL_CHECK_FAILED',
      409,
    );
  }
}
