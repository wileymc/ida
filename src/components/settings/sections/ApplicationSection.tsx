import { ApplicationSection as SharedApplicationSection, type ApplicationSectionProps } from "../../../../packages/ui/src/ApplicationSection";
import { isDesktop } from "../../../lib/platform";
import { AppUpdateCard } from "../../AppUpdateCard";
type Props = Omit<ApplicationSectionProps, "desktop" | "updateCard" | "applicationName"> & {
  updateProgress?: { downloaded: number; total: number | null } | null;
  onInstallUpdate?: () => void;
};
export function ApplicationSection({updateProgress,onInstallUpdate,...props}:Props) {
 return <SharedApplicationSection {...props} desktop={isDesktop()} updateCard={<AppUpdateCard status={props.updateStatus} updateInfo={props.updateInfo} progress={updateProgress} onInstallUpdate={onInstallUpdate} className="settings-application-update-card"/>}/>;
}
