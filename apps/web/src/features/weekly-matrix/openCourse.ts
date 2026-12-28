import { createContext, useContext } from 'react';
import type { MatrixShow } from './matrixApi';

/** Opens the course details for a learning block's enrollment; null where the matrix is read-only. */
export type OpenCourse = (enrollmentId: string) => void;

export const OpenCourseContext = createContext<OpenCourse | null>(null);

export const useOpenCourse = () => useContext(OpenCourseContext);

/** Opens a person's overview (work and learning together); null where there is none. */
export const OpenPersonContext = createContext<((userId: string) => void) | null>(null);

export const useOpenPerson = () => useContext(OpenPersonContext);

/** Which blocks the matrix draws ("Show"). */
export const ShowContext = createContext<MatrixShow>('both');

export const useShow = () => useContext(ShowContext);
