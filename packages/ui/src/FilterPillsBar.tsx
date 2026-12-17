import type { ReactNode } from "react";
import { LuX } from "react-icons/lu";
import "./CollectionControls.css";
export function FilterPillsBar({groups,onClearAll,children}: {groups:readonly {key:string;label:string;values:readonly string[];renderValue?:(value:string)=>ReactNode;onClear:()=>void}[];onClearAll:()=>void;children?:ReactNode}) {
  const active=groups.filter(group=>group.values.length);
  if(!active.length&&!children)return null;
  return <div className="accounts-filter-bar">{active.map(group=><div key={group.key} className="accounts-filter-pill accounts-filter-pill--grouped">
    <span className="accounts-filter-pill__category">{group.label}</span>{group.values.length>1&&<span className="accounts-filter-pill__operator">is any of</span>}
    <span className="accounts-filter-pill__values">{group.values.slice(0,2).map((value,index)=><span key={value} className="accounts-filter-pill__single">{index ? ", " : ""}{group.renderValue ? group.renderValue(value) : value}</span>)}{group.values.length>2&&<span className="accounts-filter-pill__more">+{group.values.length-2}</span>}</span>
    <button type="button" className="accounts-filter-pill__close" aria-label={`Clear ${group.label.toLowerCase()} filters`} onClick={group.onClear}><LuX size={10}/></button>
  </div>)}{active.length>0&&<button type="button" className="accounts-filter-bar__clear" onClick={onClearAll}>Clear all</button>}{children}</div>;
}
