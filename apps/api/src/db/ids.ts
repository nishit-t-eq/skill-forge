import { v7 as uuidv7 } from 'uuid';

/** Time-ordered UUIDv7 for primary keys (spec Section 4). */
export function newId(): string {
  return uuidv7();
}
