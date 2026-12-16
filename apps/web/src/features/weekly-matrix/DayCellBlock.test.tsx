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
});
