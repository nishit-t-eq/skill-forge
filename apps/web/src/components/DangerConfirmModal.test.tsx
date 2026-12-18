import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DangerConfirmModal, type DangerConfirmModalProps } from './DangerConfirmModal';

function renderModal(over: Partial<DangerConfirmModalProps> = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(
    <>
      <button type="button">Opener</button>
      <DangerConfirmModal
        open
        title="Revoke this certificate?"
        impact={<p>Ravi Kumar · Security Awareness</p>}
        warning="This cannot be undone."
        confirmLabel="Revoke certificate"
        typedPhrase="REVOKE"
        reason={{ label: 'Reason', minLength: 5, maxLength: 255 }}
        onConfirm={onConfirm}
        onCancel={onCancel}
        {...over}
      />
    </>,
  );
  return { onConfirm, onCancel };
}

describe('DangerConfirmModal', () => {
  it('is an accessible dialog with the impact and the warning', () => {
    renderModal();
    const dialog = screen.getByRole('alertdialog', { name: 'Revoke this certificate?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription('This cannot be undone.');
    expect(screen.getByText('Ravi Kumar · Security Awareness')).toBeInTheDocument();
    expect(screen.getByLabelText('Reason')).toHaveFocus();
  });

  it('keeps the confirm button disabled until the reason and the phrase are right', async () => {
    const { onConfirm } = renderModal();
    const confirm = screen.getByRole('button', { name: 'Revoke certificate' });
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Reason'), 'Answers were shared');
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Type REVOKE to confirm/), 'revoke');
    expect(confirm).toBeDisabled();
    await userEvent.clear(screen.getByLabelText(/Type REVOKE to confirm/));
    await userEvent.type(screen.getByLabelText(/Type REVOKE to confirm/), 'REVOKE');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({ reason: 'Answers were shared', password: '' });
  });

  it('works without a phrase or a reason when none is asked for', async () => {
    const { onConfirm } = renderModal({ typedPhrase: undefined, reason: undefined });
    await userEvent.click(screen.getByRole('button', { name: 'Revoke certificate' }));
    expect(onConfirm).toHaveBeenCalledWith({ reason: '', password: '' });
  });

  it('can ask for a tick box and the password again, and passes the password on', async () => {
    const { onConfirm } = renderModal({
      reason: undefined,
      acknowledgement: 'I have kept an archive or no archive is needed',
      password: { label: 'Your password', hint: 'We check it is you.' },
    });
    const confirm = screen.getByRole('button', { name: 'Revoke certificate' });
    expect(screen.getByLabelText(/Type REVOKE to confirm/)).toHaveFocus();
    await userEvent.type(screen.getByLabelText(/Type REVOKE to confirm/), 'REVOKE');
    expect(confirm).toBeDisabled();
    await userEvent.click(screen.getByLabelText('I have kept an archive or no archive is needed'));
    expect(confirm).toBeDisabled();
    const password = screen.getByLabelText('Your password');
    expect(password).toHaveAttribute('type', 'password');
    expect(password).toHaveAccessibleDescription('We check it is you.');
    await userEvent.type(password, 'my secret');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith({ reason: '', password: 'my secret' });
  });

  it('closes with Escape or Cancel, but not while the action runs', async () => {
    const { onCancel } = renderModal();
    await userEvent.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('ignores Escape and shows the server message while pending', async () => {
    const { onCancel } = renderModal({ pending: true, error: 'This certificate is already revoked.' });
    await userEvent.keyboard('{Escape}');
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('This certificate is already revoked.');
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled();
  });

  it('renders nothing when closed', () => {
    renderModal({ open: false });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});
