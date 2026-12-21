import { Navigate, Route, Routes } from 'react-router-dom';
import { ReviewDetailPage } from './ReviewDetailPage';
import { ReviewQueuePage } from './ReviewQueuePage';

/** Review: the queue, and one attempt's review screen (the link in the "Attempt needs your review" email). */
export function ReviewRoutes() {
  return (
    <Routes>
      <Route index element={<ReviewQueuePage />} />
      <Route path=":attemptId" element={<ReviewDetailPage />} />
      <Route path="*" element={<Navigate to="/reviews" replace />} />
    </Routes>
  );
}
