import type { ReactNode } from "react";
import { BoringAvatar } from "./BoringAvatar";
import { RadialMandalaAvatar } from "./RadialMandalaAvatar";
export function AvatarChoices({assigneeAvatarStyle,onAssigneeAvatarStyleChange,userInfo,children,description="Choose between Google photos, generative pixel art, or deterministic radial mandalas."}:{assigneeAvatarStyle:"google"|"pixel"|"radial-mandala"|"sumi-e";onAssigneeAvatarStyleChange:(style:"google"|"pixel"|"radial-mandala"|"sumi-e")=>void;userInfo?:{email:string;name?:string;picture?:string}|null;children?:ReactNode;description?:string}) {
  return (
    <div className="settings-item settings-item--stack">
      <div>
        <div className="settings-item-title">Assignee avatars</div>
        <p className="settings-item-description">
          {description}
        </p>
      </div>
      <div className="settings-avatar-options">
        <button
          type="button"
          className={`settings-avatar-option ${assigneeAvatarStyle === "google" ? "is-selected" : ""}`}
          onClick={() => onAssigneeAvatarStyleChange("google")}
        >
          <span className="settings-avatar-preview">
            {userInfo?.picture ? (
              <img
                src={userInfo.picture}
                alt={userInfo.name || userInfo.email}
                className="avatar-image--google"
              />
            ) : (
              <BoringAvatar
                seed={userInfo?.email || "google-avatar"}
                size={28}
                className="settings-avatar-preview-svg"
              />
            )}
          </span>
          <span className="settings-avatar-meta">
            <span className="settings-avatar-title">Google photo</span>
            <span className="settings-avatar-description">
              Use Google profile photos when available
            </span>
          </span>
        </button>
        <button
          type="button"
          className={`settings-avatar-option ${assigneeAvatarStyle === "pixel" ? "is-selected" : ""}`}
          onClick={() => onAssigneeAvatarStyleChange("pixel")}
        >
          <span className="settings-avatar-preview">
            <BoringAvatar
              seed={userInfo?.email || "pixel-avatar"}
              size={28}
              className="settings-avatar-preview-svg"
            />
          </span>
          <span className="settings-avatar-meta">
            <span className="settings-avatar-title">Pixel avatars</span>
            <span className="settings-avatar-description">
              Use generative pixel art avatars
            </span>
          </span>
        </button>
        <button
          type="button"
          className={`settings-avatar-option ${assigneeAvatarStyle === "radial-mandala" ? "is-selected" : ""}`}
          onClick={() => onAssigneeAvatarStyleChange("radial-mandala")}
        >
          <span className="settings-avatar-preview">
            <RadialMandalaAvatar
              seed={userInfo?.email || "radial-mandala-avatar"}
              size={28}
              className="settings-avatar-preview-svg"
            />
          </span>
          <span className="settings-avatar-meta">
            <span className="settings-avatar-title">Radial mandala</span>
            <span className="settings-avatar-description">
              Deterministic SVG avatar generated from your email
            </span>
          </span>
        </button>
        {children}
      </div>
    </div>
  );
}
