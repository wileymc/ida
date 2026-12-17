import type { ReactNode } from "react";
import { LuPlus, LuLogOut } from "react-icons/lu";
export type MenuAccount = {email:string;name:string;picture?:string|null;title?:string};
export function AccountMenuContents({userName,userEmail,userTitle,userPicture,isSuperAdmin=false,otherAccounts=[],isLoadingProfiles=false,renderAvatar,handleSwitchGoogleAccount,handleAddGoogleAccount,handleSignOut}:{
 userName:string;userEmail:string;userTitle?:string;userPicture?:string|null;isSuperAdmin?:boolean;otherAccounts?:MenuAccount[];isLoadingProfiles?:boolean;renderAvatar:(account:MenuAccount,size:number)=>ReactNode;handleSwitchGoogleAccount?:(email:string)=>void;handleAddGoogleAccount?:()=>void;handleSignOut:()=>void;
}) {return <>
              <div className="leftnav-account-menu-header">
                {renderAvatar({email:userEmail,name:userName,picture:userPicture},36)}
                <div className="leftnav-menu-user-info">
                  <span
                    className={`leftnav-menu-user-name ${
                      userName.trim().length > 22
                        ? "is-long"
                        : userName.trim().length > 16
                          ? "is-medium"
                          : ""
                    }`.trim()}
                    title={userName}
                  >
                    <span className="leftnav-menu-user-name-text">
                      {userName}
                    </span>
                    {isSuperAdmin && (
                      <span className="leftnav-admin-badge">Admin</span>
                    )}
                  </span>
                  <span className="leftnav-menu-user-email">{userTitle?.trim() || userEmail}</span>
                </div>
              </div>

              {otherAccounts.length > 0 && (
                <div className="leftnav-menu-switcher">
                  <div className="leftnav-menu-switch-title">
                    Switch account
                  </div>
                  {isLoadingProfiles ? (
                    <div className="leftnav-menu-section-hint">Loading…</div>
                  ) : (
                    <div className="leftnav-menu-switch-list">
                      {otherAccounts.map((account) => (
                        <button
                          key={account.email}
                          role="menuitem" className="leftnav-menu-switch-option"
                          onClick={() =>
                            void handleSwitchGoogleAccount?.(account.email)
                          }
                        >
                          {renderAvatar(account,22)}
                          <span className="leftnav-menu-switch-text">
                            <span className="leftnav-menu-switch-name">
                              {account.name || account.email}
                            </span>
                            <span className="leftnav-menu-switch-email">
                              {account.email}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {handleAddGoogleAccount && <>
              {otherAccounts.length > 0 && <div className="leftnav-menu-divider" />}
              <button
                role="menuitem" className="leftnav-menu-item"
                onClick={handleAddGoogleAccount}
              >
                <LuPlus size={16} />
                <span>Add another account...</span>
              </button>
              </>}
              <button role="menuitem" className="leftnav-menu-item" onClick={handleSignOut}>
                <LuLogOut size={16} />
                <span>Sign Out</span>
              </button>
</>;}
