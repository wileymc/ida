import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LuArrowUpDown, LuCheck } from "react-icons/lu";
import { HeaderActionButton } from "./HeaderActionButton";
import "./CollectionControls.css";

export interface SortMenuContentProps<Field extends string> {
  options: readonly { value: Field; label: string }[];
  field: Field;
  direction: "asc" | "desc";
  onFieldChange: (field: Field) => void;
  onDirectionChange: (direction: "asc" | "desc") => void;
  ascendingLabel: string;
  descendingLabel: string;
}
// The account page and downstream applications use the same menu contents and styles.
export function SortMenuContent<Field extends string>({options,field,direction,onFieldChange,onDirectionChange,ascendingLabel,descendingLabel}: SortMenuContentProps<Field>) {
  return <><div className="accounts-sort-menu__options"><div className="accounts-dropdown__label">Sort by</div>
    {options.map(option=><button type="button" key={option.value} className={`accounts-dropdown__item ${field===option.value ? "accounts-dropdown__item--active" : ""}`} aria-pressed={field===option.value} onClick={()=>onFieldChange(option.value)}>{field===option.value && <LuCheck size={12}/>}<span>{option.label}</span></button>)}
  </div><div className="accounts-sort-menu__footer"><div className="accounts-dropdown__label">Order</div><div className="accounts-sort-order">
    {(["asc","desc"] as const).map(value=><button type="button" key={value} className={`accounts-sort-order__button ${direction===value ? "accounts-sort-order__button--active" : ""}`} aria-pressed={direction===value} onClick={()=>onDirectionChange(value)}>{value==="asc" ? ascendingLabel : descendingLabel}</button>)}
  </div></div></>;
}
export function SortMenu<Field extends string>({open,onOpenChange,ariaLabel,iconOnly=true,menuClassName="",...content}: SortMenuContentProps<Field> & {open:boolean;onOpenChange:(open:boolean)=>void;ariaLabel:string;iconOnly?:boolean;menuClassName?:string}) {
  const trigger=useRef<HTMLButtonElement>(null);const menu=useRef<HTMLDivElement>(null);
  const [position,setPosition]=useState<{top:number;left:number;maxHeight:number}|null>(null);
  useLayoutEffect(()=>{
    if(!open){setPosition(null);return;}
    const place=()=>{const rect=trigger.current?.getBoundingClientRect();if(!rect)return;const height=window.visualViewport?.height ?? window.innerHeight;setPosition({top:rect.bottom+4,left:Math.max(8,Math.min(rect.right-220,window.innerWidth-228)),maxHeight:Math.max(120,height-rect.bottom-12)});};
    const outside=(event:PointerEvent)=>{if(!trigger.current?.contains(event.target as Node)&&!menu.current?.contains(event.target as Node))onOpenChange(false);};
    const escape=(event:KeyboardEvent)=>{if(event.key==="Escape"){event.preventDefault();onOpenChange(false);trigger.current?.focus();}};
    place();document.addEventListener("pointerdown",outside);document.addEventListener("keydown",escape);window.addEventListener("resize",place);window.addEventListener("scroll",place,true);window.visualViewport?.addEventListener("resize",place);
    return()=>{document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",escape);window.removeEventListener("resize",place);window.removeEventListener("scroll",place,true);window.visualViewport?.removeEventListener("resize",place);};
  },[open,onOpenChange]);
  return <><HeaderActionButton ref={trigger} label="Sort" aria-label={ariaLabel} icon={<LuArrowUpDown/>} iconOnly={iconOnly} selected={open} aria-expanded={open} aria-haspopup="dialog" onClick={()=>onOpenChange(!open)}/>
    {open&&position&&createPortal(<div ref={menu} className={`accounts-dropdown__menu accounts-dropdown__menu--portal accounts-sort-menu ${menuClassName}`} role="dialog" aria-label="Sort options" style={position}><SortMenuContent {...content}/></div>,document.body)}
  </>;
}
