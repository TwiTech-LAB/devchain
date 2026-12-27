/** The bridge gives the same answer for a change of DevChain 0.30.0 and older. */
export const ACCESS_CHANGE_WAITS = {
  status: 503,
  code: 'ACCESS_CHANGE_WAITS',
  message:
    'This change of access waits for the DevChain sign-in service. This call did not run. Try again later. Access that worked before still works.',
} as const;

export class OperationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: unknown = null,
  ) {
    super(message);
  }
}
