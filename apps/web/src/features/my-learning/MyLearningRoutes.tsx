import { Navigate, Route, Routes } from 'react-router-dom';
import { CoursePlayerPage } from './CoursePlayerPage';
import { MyLearningPage } from './MyLearningPage';
import { ExamCheckPage } from './proctoring/ExamCheckPage';
import { TestPlayerPage } from './TestPlayerPage';

/** My Learning: the list of assignments, a course player per enrollment, the proctored exam check screen, and test attempts. */
export function MyLearningRoutes() {
  return (
    <Routes>
      <Route index element={<MyLearningPage />} />
      <Route path=":enrollmentId" element={<CoursePlayerPage />} />
      <Route path=":enrollmentId/check" element={<ExamCheckPage />} />
      <Route path=":enrollmentId/attempts/:attemptId" element={<TestPlayerPage />} />
      <Route path="*" element={<Navigate to="/my-learning" replace />} />
    </Routes>
  );
}
