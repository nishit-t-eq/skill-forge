import { createContext, useContext } from 'react';

/** Opens the course details for a learning block's enrollment; null where the matrix is read-only. */
export type OpenCourse = (enrollmentId: string) => void;

export const OpenCourseContext = createContext<OpenCourse | null>(null);

export const useOpenCourse = () => useContext(OpenCourseContext);
