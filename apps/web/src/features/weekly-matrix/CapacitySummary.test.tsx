import { summarizeWeek, type DayBlockInput } from '@skillforge/shared';
import { render, screen } from '@testing-library/react';
import { CapacitySummary } from './CapacitySummary';

const week = (blocks: DayBlockInput[][], holidays: number[] = []) =>
  blocks.map((b, i) => ({ capacityHours: holidays.includes(i) ? 0 : 8, blocks: b }));

describe('CapacitySummary', () => {
  it('shows a green "Fully Scheduled" pill when there is no bench time', () => {
    const summary = summarizeWeek(week(Array.from({ length: 5 }, () => [{ kind: 'PROJECT' as const, hours: 8 }])));
    render(<CapacitySummary summary={summary} />);
    const pill = screen.getByText('Fully Scheduled (40h)');
    expect(pill).toHaveAttribute('data-variant', 'scheduled');
    expect(pill.className).toContain('bg-pill-dedicated-bg');
  });

  it('lists training and bench hours when partially scheduled', () => {
    const summary = summarizeWeek(week([[{ kind: 'LEARNING', hours: 4 }], [], [], [], []]));
    render(<CapacitySummary summary={summary} />);
    expect(screen.queryByText(/Fully Scheduled/)).not.toBeInTheDocument();
    expect(screen.getByText('Training: 4h')).toBeInTheDocument();
    expect(screen.getByText('Bench: 36h')).toBeInTheDocument();
  });

  it('shortens the week for a public holiday', () => {
    const summary = summarizeWeek(week([[{ kind: 'PROJECT', hours: 8 }], [{ kind: 'PROJECT', hours: 8 }], [{ kind: 'PROJECT', hours: 8 }], [{ kind: 'PROJECT', hours: 8 }], []], [4]));
    render(<CapacitySummary summary={summary} />);
    expect(screen.getByText('Fully Scheduled (32h)')).toBeInTheDocument();
  });

  it('warns when more hours are booked than the day holds', () => {
    const summary = summarizeWeek(week([[{ kind: 'PROJECT', hours: 8 }, { kind: 'LEARNING', hours: 2 }], [], [], [], []]));
    render(<CapacitySummary summary={summary} />);
    expect(screen.getByText(/Over by 2h/)).toBeInTheDocument();
  });
});
