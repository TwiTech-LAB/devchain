import type {
  ProjectCheckoutInspection,
  ProjectCheckoutIssue,
} from '@/modules/worktrees/worktrees.types';
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { DeleteProjectDialog } from './DeleteProjectDialog';

jest.mock('@radix-ui/react-dialog', () => {
  const actual = jest.requireActual('@radix-ui/react-dialog');
  return {
    ...actual,
    Portal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  };
});

describe('DeleteProjectDialog', () => {
  const defaultProps = {
    projectName: 'My Project',
    open: true,
    onOpenChange: jest.fn(),
    onConfirm: jest.fn(),
    isDeleting: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders project name in confirmation message', () => {
    render(<DeleteProjectDialog {...defaultProps} />);
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(
      /My Project.*stops.*running agents/i,
    );
  });

  it('shows protected paths for tracks and detached lanes and prevents discard when blocked', () => {
    const work: ProjectCheckoutIssue = {
      kind: 'track',
      name: 'feature',
      path: '/feature',
      state: 'work',
      files: [
        { path: 'app.ts', status: 'M' },
        { path: 'test.ts', status: 'A' },
        { path: 'lib', status: ' M' },
      ],
      localWork: [
        { path: 'lib', reason: 'Submodule lib has no remote.', identity: 'a'.repeat(40) },
        { path: 'lib', reason: 'Submodule lib has unpublished commits.', identity: 'b'.repeat(40) },
      ],
      differingEnvFiles: ['.env'],
      reason: 'Modified files',
    };
    const refusal: ProjectCheckoutInspection = {
      discardToken: 'token',
      checkouts: [
        work,
        {
          ...work,
          kind: 'lane',
          name: 'old',
          path: '/old',
          state: 'detached',
          files: [],
          localWork: [
            { path: 'staged.txt', reason: 'Staged in missing checkout', identity: 'c'.repeat(64) },
          ],
          differingEnvFiles: [],
        },
      ],
    };
    const { rerender } = render(<DeleteProjectDialog {...defaultProps} refusal={refusal} />);
    expect(screen.getByRole('dialog', { name: /checkouts hold work/i })).toBeInTheDocument();
    expect(screen.getByText(/Track feature/)).toBeInTheDocument();
    expect(screen.getByText(/Lane old/)).toBeInTheDocument();
    const ordinary = within(screen.getByRole('list', { name: 'Uncommitted files' }));
    for (const path of ['app.ts', 'test.ts', 'lib'])
      expect(ordinary.getByText(path)).toBeInTheDocument();
    expect(screen.getByText('.env')).toBeInTheDocument();
    const [linked, detached] = screen.getAllByRole('list', {
      name: 'Work that only this checkout holds',
    });
    expect(within(linked).getAllByText('lib')).toHaveLength(2);
    expect(linked).toHaveTextContent('Submodule lib has no remote.');
    expect(linked).toHaveTextContent('Submodule lib has unpublished commits.');
    expect(detached).toHaveTextContent('staged.txt');
    expect(detached).toHaveTextContent('Staged in missing checkout');
    expect(ordinary.queryByText('staged.txt')).toBeNull();
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/[a-f0-9]{40}/);
    expect(screen.getByText(/checkout link.*cannot check.*folder/i)).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Delete and discard' });
    fireEvent.click(confirm);
    rerender(
      <DeleteProjectDialog
        {...defaultProps}
        refusal={{
          ...refusal,
          checkouts: [
            ...refusal.checkouts,
            {
              ...work,
              name: 'busy',
              path: '/busy',
              state: 'blocked',
              reason: 'Locked',
              files: [],
              localWork: [],
              differingEnvFiles: [],
            },
          ],
        }}
      />,
    );
    expect(screen.getByText(/Locked/)).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(defaultProps.onConfirm).toHaveBeenCalledTimes(1);
  });

  it('moves focus from the discard button to the heading on each new report', () => {
    const report = (name: string): ProjectCheckoutInspection => ({
      discardToken: name,
      checkouts: [
        {
          name,
          kind: 'track',
          state: 'work',
          path: name,
          reason: 'Changes',
          files: [],
          localWork: [],
          differingEnvFiles: [],
        },
      ],
    });
    const first = report('first');
    const { rerender } = render(<DeleteProjectDialog {...defaultProps} />);
    rerender(<DeleteProjectDialog {...defaultProps} refusal={first} />);
    expect(screen.getByRole('heading', { name: /checkouts hold work/i })).toHaveFocus();
    const button = screen.getByRole('button', { name: 'Delete and discard' });
    button.focus();
    fireEvent.click(button);
    rerender(<DeleteProjectDialog {...defaultProps} refusal={first} isDeleting />);
    rerender(<DeleteProjectDialog {...defaultProps} refusal={report('second')} />);
    expect(screen.getByRole('heading', { name: /checkouts hold work/i })).toHaveFocus();
    expect(screen.getByText('Track second')).toBeInTheDocument();
  });

  it('offers a regular delete retry when checkout state changed to an empty report', () => {
    render(
      <DeleteProjectDialog {...defaultProps} refusal={{ checkouts: [], discardToken: 'empty' }} />,
    );
    expect(screen.getByRole('dialog', { name: /checkout state changed/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(defaultProps.onConfirm).toHaveBeenCalledTimes(1);
  });

  it('calls onConfirm when Delete button is clicked', () => {
    render(<DeleteProjectDialog {...defaultProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(defaultProps.onConfirm).toHaveBeenCalledTimes(1);
  });

  it('calls onOpenChange(false) when Cancel button is clicked', () => {
    render(<DeleteProjectDialog {...defaultProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(defaultProps.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('disables Delete button while deleting', () => {
    render(<DeleteProjectDialog {...defaultProps} isDeleting={true} />);
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
  });
});
