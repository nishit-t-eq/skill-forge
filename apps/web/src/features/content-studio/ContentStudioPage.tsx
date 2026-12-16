import { Package } from 'lucide-react';
import { Navigate, NavLink, Route, Routes } from 'react-router-dom';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { cx } from '@/components/ui/cx';
import { AssetLibraryPage } from './assets/AssetLibraryPage';
import { CourseEditorPage } from './courses/CourseEditorPage';
import { CoursesPage } from './courses/CoursesPage';

const TABS = [
  { path: 'courses', label: 'Courses' },
  { path: 'assets', label: 'Asset Library' },
  { path: 'bundles', label: 'Bundles' },
] as const;

const comingNext = (icon: typeof Package, title: string) => (
  <Card>
    <StateMessage icon={icon} title={title} body="This part of Content Studio is being built next." />
  </Card>
);

/** Content Studio (spec section 8): Courses, Asset Library and Bundles. Questions arrive with Part 2. */
export function ContentStudioPage() {
  return (
    <div className="space-y-4">
      <nav aria-label="Content Studio">
        <ul className="flex gap-1 border-b border-border-subtle">
          {TABS.map((t) => (
            <li key={t.path}>
              <NavLink
                to={t.path}
                className={({ isActive }) =>
                  cx(
                    '-mb-px inline-flex h-10 items-center border-b-2 px-3 text-base font-medium',
                    isActive ? 'border-brand text-fg' : 'border-transparent text-fg-secondary hover:text-fg',
                  )
                }
              >
                {t.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <Routes>
        <Route index element={<Navigate to="courses" replace />} />
        <Route path="assets" element={<AssetLibraryPage />} />
        <Route path="courses" element={<CoursesPage />} />
        <Route path="courses/:courseId" element={<CourseEditorPage />} />
        <Route path="bundles" element={comingNext(Package, 'Bundles')} />
        <Route path="*" element={<Navigate to="courses" replace />} />
      </Routes>
    </div>
  );
}
