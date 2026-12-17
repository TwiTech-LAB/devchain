import { render, screen, fireEvent } from '@testing-library/react';
import { PresetDialog } from './PresetDialog';
import { validatePresetAvailability } from '@/ui/lib/preset-validation';

function renderChoices() {
  const agent = { id: 'a', name: 'Coder', profileId: 'p' };
  const presets = ['fast', 'missing'].map((name) =>
    validatePresetAvailability(
      { name, agentConfigs: [{ agentName: agent.name, providerConfigName: name }] },
      [agent],
      new Map([['p', [{ id: 'f', name: 'fast', profileId: 'p', providerId: 'model' }]]]),
    ),
  );
  const onApply = jest.fn();
  const onOpenChange = jest.fn();
  render(
    <PresetDialog
      open
      presets={presets}
      activePreset="fast"
      applying={false}
      onApply={onApply}
      onOpenChange={onOpenChange}
    />,
  );
  return { onApply, onOpenChange };
}

// The dialog exposes the validation reason without needing pointer events on a disabled button.
it('keeps missing configurations readable and unavailable', () => {
  const { onApply, onOpenChange } = renderChoices();
  const unavailable = screen.getByRole('button', {
    name: /Missing configuration.*Coder → missing/,
  });
  expect(unavailable).toBeDisabled();
  fireEvent.click(unavailable);
  expect(onApply).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
});

// The choice owns dismissal, while the page owns validation and any follow-up confirmation.
it('marks the active preset and dismisses when applying it', () => {
  const { onApply, onOpenChange } = renderChoices();
  fireEvent.click(screen.getByRole('button', { name: /fast Active/ }));
  expect(onApply).toHaveBeenCalledWith('fast');
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
