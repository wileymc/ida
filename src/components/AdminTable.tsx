import type { ReactElement, ReactNode } from "react";
import "./AdminTable.css";

interface AdminTableProps {
  label: string;
  headings: readonly string[] | ReactElement;
  children: ReactNode;
  className?: string;
  columns?: ReactElement;
  emptyState?: ReactNode;
  footer?: ReactNode;
}

export function AdminTable({
  label,
  headings,
  children,
  className = "",
  columns,
  emptyState,
  footer,
}: AdminTableProps) {
  return (
    <div className={`admin-table-frame ${className}`}>
      <div className="admin-table-scroll">
        <table className="admin-table" aria-label={label}>
          {columns}
          <thead>
            <tr>
              {Array.isArray(headings)
                ? headings.map((heading) => <th key={heading} scope="col">{heading}</th>)
                : headings}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
        {emptyState && <div className="admin-table-empty">{emptyState}</div>}
      </div>
      {footer && <div className="admin-table-footer">{footer}</div>}
    </div>
  );
}
