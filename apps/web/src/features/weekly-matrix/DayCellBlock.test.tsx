import { render, screen } from '@testing-library/react';
import { DayCellBlock } from './DayCellBlock';

describe('DayCellBlock', () => {
  it('renders italic "Bench" when a day has no blocks', () => {
    render(<DayCellBlock blocks={[]} />);
    const bench = screen.getByText('Bench');
    expect(bench).toBeInTheDocument();
    expect(bench).toHaveClass('italic');
  });

  it('renders title and hours per day for each block with its colour variant', () => {
    render(
      <DayCellBlock
        blocks={[
          { kind: 'PROJECT', title: 'Client Portal', hours: 4 },
          { kind: 'LEARNING', title: 'React Testing', hours: 2.5, blockType: 'EXAM' },
          { kind: 'LEARNING', title: 'Python Basics', hours: 2, status: 'COMPLETED' },
        ]}
      />,
    );
    expect(screen.queryByText('Bench')).not.toBeInTheDocument();
    expect(screen.getByText('Client Portal')).toBeInTheDocument();
    expect(screen.getByText('4h / day')).toBeInTheDocument();
    expect(screen.getByText('2.5h / day')).toBeInTheDocument();
    const variants = screen.getAllByRole('listitem').map((li) => li.getAttribute('data-variant'));
    expect(variants).toEqual(['project', 'exam', 'completed']);
  });

  it('marks unfinished learning as overdue', () => {
    render(<DayCellBlock overdue blocks={[{ kind: 'LEARNING', title: 'SQL', hours: 2, status: 'PLANNED' }]} />);
    expect(screen.getByRole('listitem')).toHaveAttribute('data-variant', 'overdue');
  });

  it('marks a public holiday instead of bench', () => {
    render(<DayCellBlock blocks={[]} holiday="Christmas Day" freeHours={0} />);
    expect(screen.queryByText('Bench')).not.toBeInTheDocument();
    expect(screen.getByText('Christmas Day')).toBeInTheDocument();
  });

  it('shows the bench time left after project work and training', () => {
    render(<DayCellBlock blocks={[{ kind: 'PROJECT', title: 'Client Portal', hours: 3 }, { kind: 'LEARNING', title: 'SQL', hours: 2 }]} freeHours={3} />);
    expect(screen.getByText('Bench 3h')).toBeInTheDocument();
  });

  it('flags a day booked beyond 8 hours', () => {
    render(<DayCellBlock blocks={[{ kind: 'PROJECT', title: 'Client Portal', hours: 8 }, { kind: 'LEARNING', title: 'SQL', hours: 2 }]} freeHours={0} overbookedHours={2} />);
    expect(screen.getByText(/Over by 2h/)).toBeInTheDocument();
    expect(screen.queryByText(/^Bench/)).not.toBeInTheDocument();
  });

  it('shows an employee day off instead of bench', () => {
    render(<DayCellBlock blocks={[]} capacityHours={0} freeHours={0} />);
    expect(screen.getByText('Day off')).toBeInTheDocument();
    expect(screen.queryByText('Bench')).not.toBeInTheDocument();
  });
});
