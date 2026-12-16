import { summarizeWeek } from '@skillforge/shared';
import { render, screen } from '@testing-library/react';
import { CapacitySummary } from './CapacitySummary';

describe('CapacitySummary', () => {
  it('shows a green "Fully Scheduled" pill when there is no bench time', () => {
    const summary = summarizeWeek(40, Array.from({ length: 5 }, () => [{ kind: 'PROJECT' as const, hours: 8 }]));
    render(<CapacitySummary summary={summary} />);
    const pill = screen.getByText('Fully Scheduled (40h)');
    expect(pill).toHaveAttribute('data-variant', 'scheduled');
    expect(pill.className).toContain('bg-pill-dedicated-bg');
  });

  it('lists training and bench hours when partially scheduled', () => {
    const summary = summarizeWeek(40, [[{ kind: 'LEARNING', hours: 4 }], [], [], [], []]);
    render(<CapacitySummary summary={summary} />);
    expect(screen.queryByText(/Fully Scheduled/)).not.toBeInTheDocument();
    expect(screen.getByText('Training: 4h')).toBeInTheDocument();
    expect(screen.getByText('Bench: 36h')).toBeInTheDocument();
  });
});
