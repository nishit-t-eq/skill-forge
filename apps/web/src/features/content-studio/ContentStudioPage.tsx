import { Navigate, NavLink, Route, Routes } from 'react-router-dom';
import { cx } from '@/components/ui/cx';
import { AssetLibraryPage } from './assets/AssetLibraryPage';
import { BundleEditorPage } from './bundles/BundleEditorPage';
import { BundlesPage } from './bundles/BundlesPage';
import { CourseEditorPage } from './courses/CourseEditorPage';
import { CoursesPage } from './courses/CoursesPage';
import { DeletedItemsPage } from './deleted/DeletedItemsPage';
import { QuestionBankPage } from './questions/QuestionBankPage';

const TABS = [
  { path: 'courses', label: 'Courses' },
  { path: 'questions', label: 'Questions' },
  { path: 'assets', label: 'Asset Library' },
  { path: 'bundles', label: 'Bundles' },
  { path: 'deleted', label: 'Archived / Deleted' },
] as const;

/** Content Studio (spec section 8): Courses, Questions, Asset Library, Bundles and Archived / Deleted (spec 11.1). */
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
        <Route path="questions" element={<QuestionBankPage />} />
        <Route path="assets" element={<AssetLibraryPage />} />
        <Route path="courses" element={<CoursesPage />} />
        <Route path="courses/:courseId" element={<CourseEditorPage />} />
        <Route path="bundles" element={<BundlesPage />} />
        <Route path="bundles/:bundleId" element={<BundleEditorPage />} />
        <Route path="deleted" element={<DeletedItemsPage />} />
        <Route path="*" element={<Navigate to="courses" replace />} />
      </Routes>
    </div>
  );
}
