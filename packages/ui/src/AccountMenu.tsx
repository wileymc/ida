import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AccountMenuContents, type MenuAccount } from "./AccountMenuContents";
import { Tooltip } from "./Tooltip";

/** Standalone host for the same account menu contents used by IDA's LeftNav. */
export function AccountMenu({account,renderAvatar,onSignOut,onAddAccount}:{
 account:MenuAccount;renderAvatar:(account:MenuAccount,size:number)=>ReactNode;onSignOut:()=>void;onAddAccount?:()=>void;
}) {
 const [open,setOpen]=useState(false);
 const [position,setPosition]=useState({top:0,left:0});
 const trigger=useRef<HTMLButtonElement>(null);
 const menu=useRef<HTMLDivElement>(null);
 useLayoutEffect(()=>{
  if(!open || !trigger.current || !menu.current)return;
  const anchor=trigger.current.getBoundingClientRect();const bounds=menu.current.getBoundingClientRect();
  setPosition({top:Math.max(8,anchor.top-bounds.height-8),left:Math.max(8,Math.min(anchor.right-bounds.width,window.innerWidth-bounds.width-8))});
  menu.current.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
 },[open]);
 useEffect(()=>{
  if(!open)return;
  const outside=(event:PointerEvent)=>{if(!menu.current?.contains(event.target as Node)&&!trigger.current?.contains(event.target as Node))setOpen(false);};
  const close=()=>setOpen(false);
  document.addEventListener("pointerdown",outside);window.addEventListener("resize",close);
  return()=>{document.removeEventListener("pointerdown",outside);window.removeEventListener("resize",close);};
 },[open]);
 const act=(action:()=>void)=>{setOpen(false);action();};
 return <div className="leftnav-user-section">
  <button ref={trigger} className="leftnav-avatar-btn" aria-label="Open account menu" aria-haspopup="menu" aria-expanded={open} onClick={()=>setOpen(!open)}>
   <Tooltip content="Open user menu" position="top" disabled={open}><span className="nav-item-icon">{renderAvatar(account,28)}</span></Tooltip>
  </button>
  {open&&createPortal(<div ref={menu} className="leftnav-account-menu" role="menu" aria-label="Account menu" style={position} onKeyDown={e=>{
   if(e.key==="Escape"){e.preventDefault();setOpen(false);trigger.current?.focus();}
   if(e.key==="Tab")setOpen(false);
   if(["ArrowDown","ArrowUp","Home","End"].includes(e.key)){
    e.preventDefault();const items=Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')??[]);if(!items.length)return;
    const current=items.indexOf(document.activeElement as HTMLButtonElement);
    const index=e.key==="Home"?0:e.key==="End"?items.length-1:(current+(e.key==="ArrowDown"?1:-1)+items.length)%items.length;items[index]?.focus();
   }
  }}><AccountMenuContents userName={account.name} userEmail={account.email} userTitle={account.title} userPicture={account.picture} renderAvatar={renderAvatar} handleSignOut={()=>act(onSignOut)} handleAddGoogleAccount={onAddAccount?()=>act(onAddAccount):undefined}/></div>,document.body)}
 </div>;
}
