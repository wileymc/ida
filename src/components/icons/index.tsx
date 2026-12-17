import {
  CiFloppyDisk,
  CiFolderOn,
  CiGlobe,
  CiStickyNote,
  CiFileOn,
  CiPaperplane,
  CiKeyboard,
  CiRedo,
  CiInboxIn,
  CiCirclePlus,
  CiCircleChevDown,
  CiCircleChevRight,
  CiCircleChevLeft,
  CiImport,
  CiGrid41,
  CiBeaker1,
  CiCompass1,
  CiTimer,
  CiWarning,
  CiFilter,
  CiCircleInfo,
} from "react-icons/ci";
import {
  FiActivity,
  FiDownload,
  FiEdit3,
  FiExternalLink,
  FiLink,
  FiMaximize2,
  FiMoreVertical,
  FiSearch,
  FiTrash2,
} from "react-icons/fi";
import { PiBugBeetleLight, PiCalendarDotsLight, PiMicrophone, PiRocketLaunchLight, PiThumbsUpLight, PiThumbsDownLight, PiSparkleLight, PiHandshakeLight, PiPresentationChartLight, PiUsersLight, PiRobotLight, PiFileMagnifyingGlassLight } from "react-icons/pi";
import { VscCloudUpload } from "react-icons/vsc";
import { IoClose } from "react-icons/io5";
import { HiOutlinePlusSm } from "react-icons/hi";
import { GoTerminal } from "react-icons/go";
import { SiSalesforce, SiHubspot } from "react-icons/si";
import { LuAudioLines } from "react-icons/lu";
const idaFullNoBg = new URL(
  "../../assets/ida-full-no-bg.png",
  import.meta.url
).toString();
const idaPlusNoBg = new URL(
  "../../assets/ida-plus-no-bg.png",
  import.meta.url
).toString();
import type { IconBaseProps } from "react-icons";
import { PiUserCircle, PiUserCircleDashed } from "react-icons/pi";
import {  TbLayoutSidebarLeftCollapse, TbLayoutSidebarLeftExpand } from "react-icons/tb";
import { LuCheck, LuLayoutDashboard, LuRows4 } from "react-icons/lu";
import { BsArrowLeftShort, BsArrowRightShort, BsArrowUpShort, BsPinAngle } from "react-icons/bs";
import { PiSidebarSimpleLight } from "react-icons/pi";





// Keep the primary Ida logos as custom SVGs
export { AppLogo } from "./AppLogo";
export { AboutLogo } from "./AboutLogo";

// Icon wrapper type for consistent API
interface IconProps {
  width?: number;
  height?: number;
  className?: string;
  title?: string;
}

// Helper to convert our props to react-icons props
const toIconProps = ({
  width,
  height,
  className,
  title,
}: IconProps): IconBaseProps => ({
  size: width || height || 16,
  className,
  title,
});

const iconWidth = ({ width, height }: IconProps) => width || height || 16;
const iconHeight = ({ width, height }: IconProps) => height || width || 16;
const navIconClassName = (variant: string, className?: string) =>
  ["ida-nav-icon", `ida-nav-icon--${variant}`, className].filter(Boolean).join(" ");
const iconTitle = (title?: string) => (title ? <title>{title}</title> : null);

// Re-export CI icons with same names for compatibility
export const AIAssistantIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={navIconClassName("ai", className)}
    viewBox="0 0 256 256"
    fill="none"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {iconTitle(title)}
    <path
      className="ida-nav-icon__part ida-nav-icon__chat-box"
      d="M40 48h176c4.42 0 8 3.58 8 8v128c0 4.42-3.58 8-8 8h-64.99L132.36 224a5.03 5.03 0 0 1-8.72 0L104.99 192H40c-4.42 0-8-3.58-8-8V56c0-4.42 3.58-8 8-8Z"
      stroke="currentColor"
      strokeWidth="12"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      className="ida-nav-icon__part ida-nav-icon__chat-line ida-nav-icon__chat-line--top"
      d="M96 104h64"
      stroke="currentColor"
      strokeWidth="12"
      strokeLinecap="round"
    />
    <path
      className="ida-nav-icon__part ida-nav-icon__chat-line ida-nav-icon__chat-line--bottom"
      d="M96 136h64"
      stroke="currentColor"
      strokeWidth="12"
      strokeLinecap="round"
    />
  </svg>
);
export const PanelRightIcon = (props: IconProps) => (
  <PiSidebarSimpleLight {...toIconProps(props)} style={{ transform: 'scaleX(-1)' }} />
);
export const SettingsIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={navIconClassName("settings", className)}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {iconTitle(title)}
    <g className="ida-nav-icon__part ida-nav-icon__settings-gear">
      <path d="M12.6,20.936H11.3a.883.883,0,0,1-.852-.654l-.774-2.833-2.5,1.435a.886.886,0,0,1-1.06-.138l-.925-.919a.884.884,0,0,1-.143-1.066l1.469-2.545L6.509,14.2l-2.787-.747a.882.882,0,0,1-.654-.851V11.3a.882.882,0,0,1,.652-.85l2.839-.777L5.12,7.171a.885.885,0,0,1,.141-1.062l.918-.918A.885.885,0,0,1,7.24,5.049L9.792,6.514l.012,0,.745-2.79a.881.881,0,0,1,.851-.655h1.3a.883.883,0,0,1,.852.655l.762,2.838,2.509-1.441a.885.885,0,0,1,1.059.138l.926.919a.882.882,0,0,1,.141,1.067L17.483,9.777l.008.022,2.786.746a.883.883,0,0,1,.653.851v1.3a.883.883,0,0,1-.654.852l-2.837.774,1.439,2.505a.881.881,0,0,1-.141,1.063l-.917.917a.888.888,0,0,1-1.063.141l-2.539-1.462L14.2,17.5l-.745,2.785A.885.885,0,0,1,12.6,20.936Zm-1.21-1h1.119l.738-2.756a.888.888,0,0,1,.528-.592l.134-.052a.873.873,0,0,1,.76.057l2.51,1.445.789-.789-1.423-2.478a.881.881,0,0,1-.048-.78l.052-.125a.875.875,0,0,1,.584-.51l2.8-.749v-1.12l-2.755-.737a.885.885,0,0,1-.592-.529l-.052-.132a.882.882,0,0,1,.057-.763L18.04,6.818l-.8-.79-2.48,1.425a.878.878,0,0,1-.772.052l-.115-.047a.888.888,0,0,1-.518-.588l-.748-2.806H11.492l-.738,2.762a.883.883,0,0,1-.539.6l-.12.045a.874.874,0,0,1-.751-.058L6.822,5.962l-.789.789L7.455,9.227a.886.886,0,0,1,.046.785l-.051.12a.876.876,0,0,1-.579.5l-2.8.758v1.121l2.757.738a.889.889,0,0,1,.591.525l.048.121a.874.874,0,0,1-.055.77L5.958,17.181l.8.791,2.47-1.419a.878.878,0,0,1,.787-.045l.106.044a.874.874,0,0,1,.526.591ZM9.75,17.482l.008,0ZM9.6,17.421l.007,0ZM6.487,14.147h0Zm.044-4.411h0Zm7.724-3.2Z" />
    </g>
    <path className="ida-nav-icon__part ida-nav-icon__settings-center" d="M12,15a3,3,0,1,1,3-3A3,3,0,0,1,12,15Zm0-5a2,2,0,1,0,2,2A2,2,0,0,0,12,10Z" />
  </svg>
);
export const StopIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="currentColor"
  >
    <rect x="4" y="4" width="16" height="16" rx="2" />
  </svg>
);
export const RecordIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="currentColor"
  >
    <circle cx="12" cy="12" r="8" />
  </svg>
);
export const TranscriptIcon = (props: IconProps) => (
  <FiActivity {...toIconProps(props)} />
);
export const TestIcon = (props: IconProps) => (
  <CiFloppyDisk {...toIconProps(props)} />
);
export const FolderIcon = (props: IconProps) => (
  <CiFolderOn {...toIconProps(props)} />
);
export const FileIcon = (props: IconProps) => (
  <CiFileOn {...toIconProps(props)} />
);
export const GlobeIcon = (props: IconProps) => (
  <CiGlobe {...toIconProps(props)} />
);
export const ClipboardIcon = (props: IconProps) => (
  <CiStickyNote {...toIconProps(props)} />
);
export const PencilIcon = (props: IconProps) => (
  <FiEdit3 {...toIconProps(props)} />
);
export const SystemPromptIcon = (props: IconProps) => (
  <CiCompass1 {...toIconProps(props)} />
);
export const DownloadIcon = (props: IconProps) => (
  <FiDownload {...toIconProps(props)} />
);
export const ExpandIcon = (props: IconProps) => (
  <FiMaximize2 {...toIconProps(props)} />
);
export const MoreVerticalIcon = (props: IconProps) => (
  <FiMoreVertical {...toIconProps(props)} />
);
export const TimerIcon = (props: IconProps) => (
  <CiTimer {...toIconProps(props)} />
);
export const SidebarCollapseIcon = (props: IconProps) => (
  <TbLayoutSidebarLeftCollapse {...toIconProps(props)} />
);
export const SidebarExpandIcon = (props: IconProps) => (
  <TbLayoutSidebarLeftExpand {...toIconProps(props)} />
);
export const SimpleCopyIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);
export const CopyIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);
export const SendIcon = (props: IconProps) => (
  <CiPaperplane {...toIconProps(props)} />
);
export const KeyboardIcon = (props: IconProps) => (
  <CiKeyboard {...toIconProps(props)} />
);
export const DevToolsIcon = (props: IconProps) => (
  <GoTerminal {...toIconProps(props)} />
);
export const CalendarIcon = ({ width, height, className }: IconProps) => (
  <PiCalendarDotsLight {...toIconProps({ width, height, className })} />
);
export const SalesforceIcon = (props: IconProps) => (
  <SiSalesforce {...toIconProps(props)} />
);
export const HubspotIcon = (props: IconProps) => (
  <SiHubspot {...toIconProps(props)} />
);
export const GongIcon = (props: IconProps) => (
  <LuAudioLines {...toIconProps(props)} aria-label="Gong" />
);
export const IdaFullIcon = (props: IconProps) => (
  <span
    aria-label="Ida"
    title={props.title}
    className={props.className}
    style={{
      display: "inline-block",
      width: props.width || props.height || 16,
      height: props.height || props.width || 16,
      backgroundColor: "currentColor",
      WebkitMaskImage: `url(${idaFullNoBg})`,
      WebkitMaskRepeat: "no-repeat",
      WebkitMaskSize: "contain",
      WebkitMaskPosition: "center",
      maskImage: `url(${idaFullNoBg})`,
      maskRepeat: "no-repeat",
      maskSize: "contain",
      maskPosition: "center",
    }}
  />
);
export const IdaPlusIcon = (props: IconProps) => (
  <span
    aria-label="Ida"
    title={props.title}
    className={props.className}
    style={{
      display: "inline-block",
      width: props.width || props.height || 16,
      height: props.height || props.width || 16,
      backgroundColor: "currentColor",
      WebkitMaskImage: `url(${idaPlusNoBg})`,
      WebkitMaskRepeat: "no-repeat",
      WebkitMaskSize: "contain",
      WebkitMaskPosition: "center",
      maskImage: `url(${idaPlusNoBg})`,
      maskRepeat: "no-repeat",
      maskSize: "contain",
      maskPosition: "center",
    }}
  />
);
export const SessionIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={iconWidth({ width, height })}
    height={iconHeight({ width, height })}
    className={navIconClassName("session", className)}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {iconTitle(title)}
    <rect className="ida-nav-icon__part ida-nav-icon__session-cover" x="5.5" y="2.56" width="13" height="18.88" rx="2" />
    <circle className="ida-nav-icon__part ida-nav-icon__session-photo" cx="12" cy="9.06" r="3" />
    <path className="ida-nav-icon__part ida-nav-icon__session-line" d="M9 17.94h6" />
  </svg>
);

export const RowsIcon = (props: IconProps) => (
  <LuRows4 {...toIconProps(props)} />
);

// Custom account mark, drawn on Lucide's 24px / 2px stroke grid so it has the
// same visual weight and inherits the same currentColor opacity as Lucide icons.
export const AccountIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={iconWidth({ width, height })}
    height={iconHeight({ width, height })}
    className={navIconClassName("account", className)}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {iconTitle(title)}
    <path className="ida-nav-icon__part ida-nav-icon__account-ground" d="M3 21h18" />
    <path className="ida-nav-icon__part ida-nav-icon__account-tower" d="M5 21V7l8-4v18" />
    <path className="ida-nav-icon__part ida-nav-icon__account-wing" d="M19 21V11l-6-4" />
    <path className="ida-nav-icon__part ida-nav-icon__account-window ida-nav-icon__account-window--one" d="M9 9v.01" />
    <path className="ida-nav-icon__part ida-nav-icon__account-window ida-nav-icon__account-window--two" d="M9 12v.01" />
    <path className="ida-nav-icon__part ida-nav-icon__account-window ida-nav-icon__account-window--three" d="M9 15v.01" />
    <path className="ida-nav-icon__part ida-nav-icon__account-window ida-nav-icon__account-window--four" d="M9 18v.01" />
  </svg>
);

// Sync server feature icons
export const LibraryIcon = (props: IconProps) => (
  <LuLayoutDashboard {...toIconProps(props)} />
);
export const RefreshIcon = (props: IconProps) => (
  <CiRedo {...toIconProps(props)} />
);
export const TrashIcon = (props: IconProps) => (
  <FiTrash2 {...toIconProps(props)} />
);
export const CloudIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {title ? <title>{title}</title> : null}
    <path
      d="M18 19a4 4 0 0 0 .2-7.99A6.5 6.5 0 0 0 6.56 9.2 4.8 4.8 0 0 0 7.2 19H18Z"
      pathLength="100"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);
export const SearchIcon = (props: IconProps) => (
  <FiSearch {...toIconProps(props)} />
);
export const ExternalLinkIcon = (props: IconProps) => (
  <FiExternalLink {...toIconProps(props)} />
);

export const LinkIcon = (props: IconProps) => (
  <FiLink {...toIconProps(props)} />
);
export const DocumentIcon = (props: IconProps) => (
  <CiFileOn {...toIconProps(props)} />
);
export const ChunksIcon = (props: IconProps) => (
  <CiGrid41 {...toIconProps(props)} />
);
export const InboxIcon = (props: IconProps) => (
  <CiInboxIn {...toIconProps(props)} />
);
export const AlertIcon = (props: IconProps) => (
  <CiWarning {...toIconProps(props)} />
);
export const AddIcon = (props: IconProps) => (
  <CiCirclePlus {...toIconProps(props)} />
);
export const ArrowLeftIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="19" y1="12" x2="5" y2="12" />
    <polyline points="12 19 5 12 12 5" />
  </svg>
);
export const UploadIcon = (props: IconProps) => (
  <CiImport {...toIconProps(props)} />
);
export const CloudUploadIcon = (props: IconProps) => (
  <VscCloudUpload {...toIconProps(props)} />
);
export const PlusIcon = (props: IconProps) => (
  <HiOutlinePlusSm {...toIconProps(props)} />
);
export const ChevronDownIcon = (props: IconProps) => (
  <CiCircleChevDown {...toIconProps(props)} />
);
export const ChevronRightIcon = (props: IconProps) => (
  <CiCircleChevRight {...toIconProps(props)} />
);
export const ChevronLeftIcon = (props: IconProps) => (
  <CiCircleChevLeft {...toIconProps(props)} />
);
// Clean nav arrows without circles
export const NavArrowLeftIcon = (props: IconProps) => (
  <BsArrowLeftShort {...toIconProps(props)} />
);
export const NavArrowRightIcon = (props: IconProps) => (
  <BsArrowRightShort {...toIconProps(props)} />
);
export const ArrowUpIcon = (props: IconProps) => (
  <BsArrowUpShort {...toIconProps(props)} />
);
// Full-size checkmark for selection, success, and completion indicators.
export const CheckIcon = ({ width, height, className, title }: IconProps) => (
  <LuCheck
    {...toIconProps({ width, height, className, title })}
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  />
);

// Preserve the circled Tasks heading icon independently of status checkmarks.
export const TasksIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={iconWidth({ width, height })}
    height={iconHeight({ width, height })}
    className={navIconClassName("check", className)}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.35"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {iconTitle(title)}
    <circle className="ida-nav-icon__part ida-nav-icon__check-ring" cx="12" cy="12" r="8.9" />
    <path className="ida-nav-icon__part ida-nav-icon__check-mark" d="M8.9 12.05 11.25 14.4 15.35 10.25" pathLength="1" />
  </svg>
);
export const NotesIcon = (props: IconProps) => (
  <CiStickyNote {...toIconProps(props)} />
);
export const TalkTracksIcon = ({ width, height, className, title }: IconProps) => (
  <PiMicrophone {...toIconProps({ width, height, className, title })} />
);
export const FilterIcon = (props: IconProps) => (
  <CiFilter {...toIconProps(props)} />
);
export const SortIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="4" y1="6" x2="16" y2="6" />
    <line x1="4" y1="12" x2="12" y2="12" />
    <line x1="4" y1="18" x2="8" y2="18" />
  </svg>
);

// Google Docs icon (official Google Docs blue color)
export const GoogleDocsIcon = ({
  width,
  height,
  className,
  style,
}: IconProps & { style?: React.CSSProperties }) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    style={style}
    viewBox="0 0 24 24"
    fill="none"
  >
    <path
      d="M14.5 2H6C4.9 2 4 2.9 4 4v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V7.5L14.5 2z"
      fill="#4285F4"
    />
    <path d="M14.5 2v5.5H20L14.5 2z" fill="#A1C2FA" />
    <path
      d="M7 13h10v1.5H7V13zM7 16h7v1.5H7V16zM7 10h10v1.5H7V10z"
      fill="white"
    />
  </svg>
);

// Cloud with X for removing from cloud
export const CloudOffIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M2 2l20 20" />
    <path d="M9.88 9.88A3 3 0 0 0 6 12.5A3.5 3.5 0 0 0 6.5 19h11a3 3 0 0 0 .59-5.93" />
    <path d="M13.73 7.75A6 6 0 0 0 6.5 12" />
  </svg>
);

// Close icon for modals
export const CloseIcon = (props: IconProps) => (
  <IoClose {...toIconProps(props)} />
);

// Test/Beaker icon
export const BeakerIcon = (props: IconProps) => (
  <CiBeaker1 {...toIconProps(props)} />
);

// Rocket icon for updates
export const RocketIcon = (props: IconProps) => (
  <PiRocketLaunchLight {...toIconProps(props)} />
);

// Sources/Library icon
export const SourcesIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={iconWidth({ width, height })}
    height={iconHeight({ width, height })}
    className={navIconClassName("sources", className)}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.35"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {iconTitle(title)}
    <ellipse className="ida-nav-icon__part ida-nav-icon__sources-top" cx="12" cy="6.9" rx="7.9" ry="3.7" />
    <path className="ida-nav-icon__part ida-nav-icon__sources-mid" d="M4.1 6.9v5.1c0 2.04 3.54 3.7 7.9 3.7s7.9-1.66 7.9-3.7V6.9" />
    <path className="ida-nav-icon__part ida-nav-icon__sources-low" d="M4.1 12v5.1c0 2.04 3.54 3.7 7.9 3.7s7.9-1.66 7.9-3.7V12" />
  </svg>
);

// User icon
export const UserIcon = (props: IconProps) => (
  <PiUserCircle {...toIconProps(props)} />
);

export const NoAssigneeIcon = (props: IconProps) => (
  <PiUserCircleDashed {...toIconProps(props)} />
);

export const KingIcon = ({ width, height, className, title }: IconProps) => (
  <svg
    width={iconWidth({ width, height })}
    height={iconHeight({ width, height })}
    className={navIconClassName("king", className)}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.35"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden={title ? undefined : true}
    role={title ? "img" : undefined}
  >
    {iconTitle(title)}
    <path className="ida-nav-icon__part ida-nav-icon__king-crown" d="M3.9 7.45 8.05 12.25 12 4.4l3.95 7.85 4.15-4.8-2.05 10.35H5.95L3.9 7.45Z" />
    <path className="ida-nav-icon__part ida-nav-icon__king-base" d="M6.7 20h10.6" />
    <circle className="ida-nav-icon__part ida-nav-icon__king-jewel ida-nav-icon__king-jewel--left" cx="8.1" cy="12.1" r=".45" fill="currentColor" stroke="none" />
    <circle className="ida-nav-icon__part ida-nav-icon__king-jewel ida-nav-icon__king-jewel--center" cx="12" cy="8.35" r=".45" fill="currentColor" stroke="none" />
    <circle className="ida-nav-icon__part ida-nav-icon__king-jewel ida-nav-icon__king-jewel--right" cx="15.9" cy="12.1" r=".45" fill="currentColor" stroke="none" />
  </svg>
);

// Pin icon for pinned resources
export const PinIcon = (props: IconProps) => (
  <BsPinAngle {...toIconProps(props)} />
);

// Bug/report icon
export const BugIcon = (props: IconProps) => (
  <PiBugBeetleLight {...toIconProps(props)} />
);

// Edit icon for editing items
export const EditIcon = (props: IconProps) => (
  <FiEdit3 {...toIconProps(props)} />
);

// Reset/Undo icon
export const ResetIcon = (props: IconProps) => (
  <CiRedo {...toIconProps(props)} />
);

// Thumbs up icon for positive feedback
export const ThumbUpIcon = (props: IconProps) => (
  <PiThumbsUpLight {...toIconProps(props)} />
);

// Thumbs down icon for negative feedback
export const ThumbDownIcon = (props: IconProps) => (
  <PiThumbsDownLight {...toIconProps(props)} />
);

// Sparkle icon for recommendations
export const RecommendationsIcon = (props: IconProps) => (
  <PiSparkleLight {...toIconProps(props)} strokeWidth={5} />
);

// Agent icon — robot for agentic AI mode
export const AgentIcon = (props: IconProps) => (
  <PiRobotLight {...toIconProps(props)} />
);

// Docs search icon — file with magnifying glass for documentation lookup
export const DocsSearchIcon = (props: IconProps) => (
  <PiFileMagnifyingGlassLight {...toIconProps(props)} />
);

// Handshake icon for negotiation
export const HandshakeIcon = (props: IconProps) => (
  <PiHandshakeLight {...toIconProps(props)} />
);

// Presentation icon for demos
export const PresentationIcon = (props: IconProps) => (
  <PiPresentationChartLight {...toIconProps(props)} />
);

export const InfoCircleIcon = (props: IconProps) => (
  <CiCircleInfo {...toIconProps(props)} />
);

// Eye icon for viewing details
export const EyeIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

// Kanban/Pipeline icon for board view
export const KanbanIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="3" y="3" width="5" height="18" rx="1" />
    <rect x="9.5" y="3" width="5" height="12" rx="1" />
    <rect x="16" y="3" width="5" height="15" rx="1" />
  </svg>
);

// Eye-off icon for excluded/hidden items
export const EyeOffIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
    <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
    <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
    <path d="m2 2 20 20" />
  </svg>
);

// Users/People icon
export const UsersIcon = (props: IconProps) => (
  <PiUsersLight {...toIconProps(props)} />
);

// No Stage icon - dashed empty circle
export const NoStageIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeDasharray="3 3"
  >
    <circle cx="12" cy="12" r="10" />
  </svg>
);

// Disqualified icon - circle with slash
export const DisqualifiedIcon = ({ width, height, className }: IconProps) => (
  <svg
    width={width || height || 16}
    height={height || width || 16}
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="12" cy="12" r="10" />
    <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
  </svg>
);
