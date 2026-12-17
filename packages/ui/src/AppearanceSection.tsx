import type { ReactNode } from "react";
import type { Theme } from "./useTheme";
import { ThemeSwitcher } from "./ThemeSwitcher";
export function AppearanceSection({theme,onThemeChange,bottomBarVisible,onToggleBottomBar,useDefaultCursor,onToggleDefaultCursor,avatarPicker,bottomBarDescription="Show the audio, sync, and account status bar at the bottom of the app."}:{
 theme:Theme;onThemeChange:(theme:Theme)=>void;bottomBarVisible:boolean;onToggleBottomBar:()=>void;useDefaultCursor:boolean;onToggleDefaultCursor:()=>void;avatarPicker:ReactNode;bottomBarDescription?:string;
}) { return (
          <div className="settings-page">
            <div className="settings-page-header">
              <h1>Appearance</h1>
              <p>Choose a theme that matches your environment.</p>
            </div>
            <div className="settings-card">
              <ThemeSwitcher
                currentTheme={theme}
                onThemeChange={onThemeChange}
              />
            </div>
            <div className="settings-card">
              <div className="settings-item">
                <div>
                  <div className="settings-item-title">Bottom Bar</div>
                  <p className="settings-item-description">
                    {bottomBarDescription}
                  </p>
                </div>
                <label className="settings-toggle">
                  <input
                    aria-label="Bottom Bar"
                    type="checkbox"
                    checked={bottomBarVisible}
                    onChange={onToggleBottomBar}
                  />
                  <span className="settings-toggle-slider" />
                </label>
              </div>
            </div>
            <div className="settings-card">
              {avatarPicker}
            </div>
            <div className="settings-card">
              <div className="settings-item">
                <div>
                  <div className="settings-item-title">Default Cursor</div>
                  <p className="settings-item-description">
                    Use the default arrow cursor everywhere instead of
                    contextual cursors (pointer, text, etc.).
                  </p>
                </div>
                <label className="settings-toggle">
                  <input
                    aria-label="Default Cursor"
                    type="checkbox"
                    checked={useDefaultCursor}
                    onChange={onToggleDefaultCursor}
                  />
                  <span className="settings-toggle-slider" />
                </label>
              </div>
            </div>
          </div>
);}
