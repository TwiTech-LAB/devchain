import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { formatUtcDate } from '@/ui/lib/analytics';
import { AnalyticsHowItsCounted } from './AnalyticsHowItsCounted';

const coverage = {
  collectedSince: '2026-10-01T00:00:00.000Z',
  rowCount: 400,
  unclassified: 3,
  unknownRoles: 2,
  missingActorDetails: 7,
};

const value = (dialog: ReturnType<typeof within>, term: string) =>
  dialog.getByText(term, { selector: 'dt' }).nextElementSibling;

describe('AnalyticsHowItsCounted', () => {
  it('opens on demand with coverage, the definitions and the limits', async () => {
    const user = userEvent.setup();
    render(<AnalyticsHowItsCounted coverage={coverage} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'How it’s counted' }));
    const dialog = within(screen.getByRole('dialog', { name: 'How it’s counted' }));

    expect(value(dialog, 'Collected since')).toHaveTextContent(
      formatUtcDate(coverage.collectedSince),
    );
    expect(value(dialog, 'Unclassified epics in this period')).toHaveTextContent('3');
    expect(value(dialog, 'Changes with missing actor details')).toHaveTextContent('7');
    expect(value(dialog, 'Changes by an unknown role')).toHaveTextContent('2');
    for (const title of ['Average per finished epic', 'Exact and estimated', 'Corrections'])
      expect(dialog.getByText(title, { selector: 'dt' })).toBeVisible();
    expect(dialog.getByText(/divided over its epics by agent time/)).toBeVisible();
    expect(dialog.getByText(/direct fix without a remediation epic/)).toBeVisible();
    expect(dialog.getByText(/It is not agent time/)).toBeVisible();
    expect(dialog.getByText(/UTC/)).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'How it’s counted' })).toHaveFocus();
  });
});
