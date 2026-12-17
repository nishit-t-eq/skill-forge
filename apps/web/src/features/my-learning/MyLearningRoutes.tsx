import { Navigate, Route, Routes } from 'react-router-dom';
import { CoursePlayerPage } from './CoursePlayerPage';
import { MyLearningPage } from './MyLearningPage';
import { TestPlayerPage } from './TestPlayerPage';

/** My Learning: the list of assignments, a course player per enrollment, and its test attempts. */
export function MyLearningRoutes() {
  return (
    <Routes>
      <Route index element={<MyLearningPage />} />
      <Route path=":enrollmentId" element={<CoursePlayerPage />} />
      <Route path=":enrollmentId/attempts/:attemptId" element={<TestPlayerPage />} />
      <Route path="*" element={<Navigate to="/my-learning" replace />} />
    </Routes>
  );
}
