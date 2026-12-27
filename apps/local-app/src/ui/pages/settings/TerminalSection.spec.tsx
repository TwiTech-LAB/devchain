import { act, fireEvent, render, screen } from '@testing-library/react';
import { TerminalSection } from './TerminalSection';
import { useSettingsData } from './useSettingsData';
import { MAX_TERMINAL_SCROLLBACK } from '@/modules/settings/services/settings.constants';

jest.mock('./useSettingsData');

const useSettingsDataMock = useSettingsData as jest.MockedFunction<typeof useSettingsData>;

const saveTerminal = jest.fn();

function mockSettingsData(settings: Record<string, unknown> | undefined) {
  useSettingsDataMock.mockReturnValue({
    settings,
    updateTerminalMutation: { mutate: saveTerminal, isPending: false },
    updateIdleTimeoutMutation: { mutate: jest.fn(), isPending: false },
  } as unknown as ReturnType<typeof useSettingsData>);
}

const stored = (scrollbackLines: number, idleTimeoutMs: number) => ({
  terminal: { scrollbackLines, seedingMaxBytes: 1024 * 1024 },
  activity: { idleTimeoutMs },
});

const scrollback = () => screen.getByLabelText('Scrollback lines');
const idleTimeout = () => screen.getByLabelText('Idle timeout (seconds)');

describe('TerminalSection', () => {
  it('keeps unsaved terminal fields when a saved idle timeout arrives', () => {
    mockSettingsData(stored(5000, 30000));
    const { rerender } = render(<TerminalSection />);
    fireEvent.change(scrollback(), { target: { value: '7000' } });

    mockSettingsData(stored(5000, 60000));
    rerender(<TerminalSection />);

    expect(scrollback()).toHaveValue(7000);
    expect(idleTimeout()).toHaveValue(60);
  });

  it('keeps an unsaved idle timeout when saved terminal settings arrive', () => {
    mockSettingsData(stored(5000, 30000));
    const { rerender } = render(<TerminalSection />);
    fireEvent.change(idleTimeout(), { target: { value: '90' } });

    mockSettingsData(stored(8000, 30000));
    rerender(<TerminalSection />);

    expect(idleTimeout()).toHaveValue(90);
    expect(scrollback()).toHaveValue(8000);
  });

  it('shows the defaults after the first load when nothing is stored', () => {
    mockSettingsData(undefined);
    const { rerender } = render(<TerminalSection />);

    mockSettingsData({});
    rerender(<TerminalSection />);

    expect(scrollback()).not.toHaveValue(null);
    expect(screen.getByLabelText('Seed snapshot cap (KB)')).not.toHaveValue(null);
    expect(idleTimeout()).not.toHaveValue(null);
  });

  it('shows the clamped value only after the save succeeded', () => {
    mockSettingsData(stored(MAX_TERMINAL_SCROLLBACK, 30000));
    render(<TerminalSection />);
    const typed = MAX_TERMINAL_SCROLLBACK + 1;
    fireEvent.change(scrollback(), { target: { value: String(typed) } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);

    // A failed save never calls `onSuccess`, so the typed value stays.
    expect(scrollback()).toHaveValue(typed);

    act(() => saveTerminal.mock.calls[0][1].onSuccess());
    expect(scrollback()).toHaveValue(MAX_TERMINAL_SCROLLBACK);
  });
});
