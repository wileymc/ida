import type { ReactNode } from "react";
import { LuArrowDown, LuArrowUp, LuArrowUpDown } from "react-icons/lu";

export function DataTable<T>({ rows, columns, rowKey, empty, caption, sort }: {
  rows: readonly T[]; columns: readonly { key: string; label: string; sortable?: boolean; align?: "left" | "right"; cell: (row: T) => ReactNode }[];
  rowKey: (row: T) => string; empty: ReactNode; caption: string;
  sort?: {key: string; direction: "asc" | "desc"; onChange: (key: string) => void};
}) {
  return <div className="foundation-table-shell"><table className="foundation-table">
    <caption className="foundation-sr-only">{caption}</caption>
    <thead><tr>{columns.map(c => {
      const sortable = Boolean(sort && c.sortable);
      const active = sortable && sort?.key === c.key;
      return <th key={c.key} scope="col" style={{ textAlign: c.align }}
        aria-sort={active ? sort!.direction === "asc" ? "ascending" : "descending" : undefined}>
        {sortable ? <button type="button" className="foundation-table-sort" aria-label={`Sort by ${c.label}`}
          style={{justifyContent:c.align === "right" ? "flex-end" : "flex-start"}}
          onClick={() => sort!.onChange(c.key)}>
          <span>{c.label}</span><span className="foundation-table-sort__indicator" aria-hidden="true">
            {active ? sort!.direction === "asc" ? <LuArrowUp size={12}/> : <LuArrowDown size={12}/> : <LuArrowUpDown size={12}/>}
          </span>
        </button> : c.label}
      </th>;
    })}</tr></thead>
    <tbody>{rows.length ? rows.map(row => <tr key={rowKey(row)}>{columns.map(c =>
      <td key={c.key} style={{ textAlign: c.align }}>{c.cell(row)}</td>)}</tr>) :
      <tr><td colSpan={columns.length}><div className="foundation-empty">{empty}</div></td></tr>}</tbody>
  </table></div>;
}
