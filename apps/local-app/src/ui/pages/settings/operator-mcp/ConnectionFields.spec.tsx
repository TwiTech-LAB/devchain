import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ClientSetup } from './ClientSetup';
import { CopyField } from './ConnectionFields';

const first = 'https://bridge.example:8443/v1/operator-links/home/first-link/mcp';
const second = first.replace('first-link', 'next-link');

// A prop change exercises replacement without relying on network refresh timing.
it('requires explicit reveal for manual copy and masks a replacement URL immediately', async () => {
  const user = userEvent.setup();
  const write = jest.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error());
  const { container, rerender } = render(<CopyField kind="URL" value={first} publicUrl />);
  await user.click(screen.getByRole('button', { name: 'Copy URL' }));
  expect(write).toHaveBeenCalledWith(first);
  expect(screen.getByRole('status')).toHaveTextContent(/reveal/i);
  expect(container.innerHTML).not.toContain('first-link');
  await user.click(screen.getByRole('button', { name: 'Reveal URL' }));
  expect(screen.getByText(first)).toHaveAttribute('tabindex', '0');
  expect(screen.getByRole('status')).toHaveTextContent(/copy the URL manually/);
  rerender(<CopyField kind="URL" value={second} publicUrl />);
  expect(screen.getByText('https://bridge.example:8443/…/mcp')).toBeVisible();
  expect(container.innerHTML).not.toMatch(/first-link|next-link/);
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  await user.click(screen.getByRole('button', { name: 'Copy URL' }));
  expect(write).toHaveBeenLastCalledWith(second);
});

// The disclosure owns the lifetime of the unmasked client examples.
it('requires reopening Client setup before showing a replacement public link', async () => {
  const user = userEvent.setup();
  const { container, rerender } = render(<ClientSetup mode="public" url={first} />);
  expect(container.innerHTML).not.toContain('first-link');
  await user.click(screen.getByRole('button', { name: 'Client setup' }));
  expect(screen.getByText(first)).toBeVisible();
  rerender(<ClientSetup mode="public" url={second} />);
  expect(container.innerHTML).not.toMatch(/first-link|next-link/);
  await user.click(screen.getByRole('button', { name: 'Client setup' }));
  expect(screen.getByText(second)).toBeVisible();
});
