import { useOpenPerson } from './openCourse';

/** A person's name on the matrix; opens their overview. */
export function PersonName({ id, name }: { id: string; name: string }) {
  const openPerson = useOpenPerson();
  if (!openPerson) return <>{name}</>;
  return (
    <button
      type="button"
      onClick={() => openPerson(id)}
      aria-label={`Overview of ${name}`}
      className="rounded-sm text-left font-bold uppercase tracking-wide text-fg underline-offset-2 hover:text-brand hover:underline"
    >
      {name}
    </button>
  );
}
