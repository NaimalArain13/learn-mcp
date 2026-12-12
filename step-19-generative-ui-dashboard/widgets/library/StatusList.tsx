// Library: a list of jobs and their state (imports, reports).
import type { StatusItem } from "../shared/types.ts";

export interface StatusListProps {
  title: string;
  items: StatusItem[];
  empty: string;
}

export function StatusList({ title, items, empty }: StatusListProps) {
  return (
    <section className="panel" aria-label={title}>
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <ul className="status">
          {items.map((item, i) => (
            <li key={i}>
              <span className="status-title">{item.title}</span> <span className="badge">{item.state}</span>
              {item.detail && <div className="muted">{item.detail}</div>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
