import { useState, useRef, useEffect, useMemo, memo, useCallback } from "react";
import { createPortal } from "react-dom";
import { SearchIcon } from "./icons";
// Ci icons
import {
  CiMicrophoneOn,
  CiStar,
  CiHeart,
  CiFlag1,
  CiBookmark,
  CiBullhorn,
  CiChat1,
  CiPen,
  CiUser,
  CiPhone,
  CiMail,
  CiDollar,
  CiTrophy,
  CiCircleCheck,
  CiHashtag,
  CiGlobe,
  CiCloud,
  CiDatabase,
  CiServer,
  CiLock,
  CiSettings,
  CiCamera,
  CiClock1,
  CiCreditCard1,
  CiDesktop,
  CiFileOn,
  CiFloppyDisk,
  CiGrid41,
  CiHome,
  CiImageOn,
  CiLink,
  CiLocationOn,
  CiMedal,
  CiMonitor,
  CiMusicNote1,
  CiPaperplane,
  CiShoppingCart,
  CiSpeaker,
  CiVideoOn,
  CiWallet,
  CiWifiOn,
} from "react-icons/ci";
// Simple Icons (brand logos)
import {
  SiReact,
  SiTypescript,
  SiJavascript,
  SiPython,
  SiRust,
  SiGo,
  SiGoogle,
  SiMeta,
  SiAmazon,
  SiAnthropic,
  SiClaude,
  SiDocker,
  SiKubernetes,
  SiAmazonwebservices,
  SiGooglecloud,
  SiApple,
  SiGithub,
  SiGitlab,
  SiSlack,
  SiNotion,
  SiFigma,
  SiOpenai,
  SiPostgresql,
  SiMongodb,
  SiRedis,
  SiGraphql,
  SiNodedotjs,
  SiTailwindcss,
  SiVercel,
  SiStripe,
  SiLinux,
  SiAndroid,
  SiSwift,
  SiElectron,
  SiVuedotjs,
  SiAngular,
  SiSvelte,
  SiNextdotjs,
  SiNuxtdotjs,
  SiFirebase,
  SiSupabase,
  SiPrisma,
  SiTerraform,
  SiAnsible,
  SiJenkins,
  SiCircleci,
  SiTravisci,
  SiNginx,
  SiApachekafka,
  SiRabbitmq,
  SiElasticsearch,
  SiKibana,
  SiGrafana,
  SiPrometheus,
  SiDatadog,
  SiSentry,
  SiJira,
  SiConfluence,
  SiAsana,
  SiTrello,
  SiMiro,
  SiAirtable,
  SiZapier,
  SiWebflow,
  SiShopify,
  SiWordpress,
  SiContentful,
  SiSanity,
  SiAuth0,
  SiOkta,
  SiTwilio,
  SiSendgrid,
  SiMailchimp,
  SiPaypal,
  SiHubspot,
  SiSalesforce,
  SiAtlassian,
  SiBitbucket,
  SiLinear,
  SiClickup,
  SiDatabricks,
  SiSnowflake,
  SiOracle,
  SiNvidia,
  SiIntel,
  SiCisco,
  SiDell,
  SiHp,
  SiLenovo,
  SiSamsung,
  SiXiaomi,
  SiTesla,
  SiZendesk,
  SiIntercom,
  SiMixpanel,
  SiHotjar,
  SiGoogleanalytics,
  SiPlausibleanalytics,
  SiCloudflare,
  SiFastly,
  SiDigitalocean,
  SiHeroku,
  SiRender,
  SiNetlify,
  SiRailway,
  SiPhp,
  SiRuby,
  SiKotlin,
  SiDart,
  SiFlutter,
  SiUnity,
  SiUnrealengine,
  SiBlender,
  SiAdobe,
  SiSketch,
  SiInvision,
  SiZoom,
  SiDiscord,
  SiTelegram,
  SiWhatsapp,
  SiInstagram,
  SiFacebook,
  SiReddit,
  SiPinterest,
  SiSnapchat,
  SiTiktok,
  SiThreads,
  SiLinkedin,
  SiX,
  SiYoutube,
  SiTwitch,
  SiSpotify,
  SiCanva,
  SiFramer,
  SiGooglemeet,
  SiGooglecalendar,
  SiGoogledocs,
  SiGooglesheets,
  SiGoogleslides,
  SiNetflix,
  SiUber,
  SiAirbnb,
  SiDropbox,
  SiEvernote,
  SiTodoist,
  SiObsidian,
  SiMarkdown,
  SiLatex,
  SiJupyter,
  SiAnaconda,
  SiPandas,
  SiNumpy,
  SiScikitlearn,
  SiTensorflow,
  SiPytorch,
  SiKeras,
  SiOpencv,
  SiHuggingface,
  SiLangchain,
} from "react-icons/si";
// Feather icons (technical/dev)
import {
  FiTerminal,
  FiCode,
  FiCpu,
  FiZap,
  FiLayers,
  FiPackage,
  FiGitBranch,
  FiGitCommit,
  FiGitPullRequest,
  FiTool,
  FiShield,
  FiActivity,
  FiPieChart,
  FiTrendingUp,
  FiTarget,
  FiAward,
  FiBox,
  FiCommand,
  FiAperture,
  FiArchive,
  FiBarChart,
  FiBarChart2,
  FiBattery,
  FiBell,
  FiBluetooth,
  FiBriefcase,
  FiCamera,
  FiCast,
  FiCheckCircle,
  FiClipboard,
  FiClock,
  FiCompass,
  FiCopy,
  FiCreditCard,
  FiCrop,
  FiDisc,
  FiDownload,
  FiDroplet,
  FiEdit,
  FiExternalLink,
  FiEye,
  FiFeather,
  FiFile,
  FiFilm,
  FiFilter,
  FiFolder,
  FiGift,
  FiGrid,
  FiHardDrive,
  FiHeadphones,
  FiHeart,
  FiHome,
  FiImage,
  FiInbox,
  FiInfo,
  FiKey,
  FiLifeBuoy,
  FiLink,
  FiList,
  FiLoader,
  FiMap,
  FiMapPin,
  FiMaximize,
  FiMessageCircle,
  FiMessageSquare,
  FiMic,
  FiMonitor,
  FiMoon,
  FiMoreHorizontal,
  FiMusic,
  FiNavigation,
  FiOctagon,
  FiPaperclip,
  FiPause,
  FiPenTool,
  FiPercent,
  FiPhone,
  FiPlay,
  FiPlusCircle,
  FiPocket,
  FiPower,
  FiPrinter,
  FiRadio,
  FiRefreshCw,
  FiRepeat,
  FiRotateCw,
  FiRss,
  FiSave,
  FiScissors,
  FiSearch,
  FiSend,
  FiServer,
  FiSettings,
  FiShare,
  FiShoppingBag,
  FiShoppingCart,
  FiSidebar,
  FiSliders,
  FiSmartphone,
  FiSpeaker,
  FiStar,
  FiStopCircle,
  FiSun,
  FiSunrise,
  FiSunset,
  FiTablet,
  FiTag,
  FiThermometer,
  FiThumbsUp,
  FiToggleLeft,
  FiTrash,
  FiTruck,
  FiTv,
  FiType,
  FiUmbrella,
  FiUnlock,
  FiUpload,
  FiUser,
  FiUserCheck,
  FiUsers,
  FiVideo,
  FiVoicemail,
  FiVolume2,
  FiWatch,
  FiWifi,
  FiWind,
  FiXCircle,
  FiZoomIn,
  FiCircle,
} from "react-icons/fi";
// VS Code icons
import {
  VscDebug,
  VscExtensions,
  VscBeaker,
  VscRocket,
  VscLightbulb,
  VscSymbolClass,
  VscSymbolMethod,
  VscAzure,
  VscBracketDot,
  VscBroadcast,
  VscBrowser,
  VscBug,
  VscCalendar,
  VscCallIncoming,
  VscCallOutgoing,
  VscChecklist,
  VscChip,
  VscCircuitBoard,
  VscCloud,
  VscCode,
  VscCoffee,
  VscComment,
  VscCommentDiscussion,
  VscCopilot,
  VscDashboard,
  VscDatabase,
  VscDebugAlt,
  VscDesktopDownload,
  VscDeviceCameraVideo,
  VscEdit,
  VscFile,
  VscFileCode,
  VscFilePdf,
  VscFileZip,
  VscFlame,
  VscFolder,
  VscGear,
  VscGist,
  VscGitMerge,
  VscGitStash,
  VscGraph,
  VscGraphLine,
  VscHeart,
  VscHome,
  VscHubot,
  VscInbox,
  VscIssues,
  VscJson,
  VscKey,
  VscLaw,
  VscLibrary,
  VscLink,
  VscListFlat,
  VscLocation,
  VscLock,
  VscMail,
  VscMegaphone,
  VscMention,
  VscMilestone,
  VscMortarBoard,
  VscMusic,
  VscNewFile,
  VscNote,
  VscNotebook,
  VscOrganization,
  VscOutput,
  VscPackage,
  VscPerson,
  VscPieChart,
  VscPin,
  VscPinned,
  VscPlay,
  VscPlug,
  VscPreview,
  VscProject,
  VscPulse,
  VscQuestion,
  VscQuote,
  VscRadioTower,
  VscRecord,
  VscReferences,
  VscRemote,
  VscRepo,
  VscReport,
  VscRequestChanges,
  VscRobot,
  VscRuby,
  VscSave,
  VscSearch,
  VscSend,
  VscServer,
  VscSettingsGear,
  VscShield,
  VscSourceControl,
  VscSparkle,
  VscSplitHorizontal,
  VscStarFull,
  VscSymbolArray,
  VscSymbolBoolean,
  VscSymbolColor,
  VscSymbolConstant,
  VscSymbolEnum,
  VscSymbolEvent,
  VscSymbolField,
  VscSymbolFile,
  VscSymbolInterface,
  VscSymbolKey,
  VscSymbolKeyword,
  VscSymbolMisc,
  VscSymbolNamespace,
  VscSymbolNumeric,
  VscSymbolOperator,
  VscSymbolParameter,
  VscSymbolProperty,
  VscSymbolRuler,
  VscSymbolSnippet,
  VscSymbolString,
  VscSymbolStructure,
  VscSymbolVariable,
  VscSync,
  VscTable,
  VscTag,
  VscTarget,
  VscTasklist,
  VscTerminal,
  VscTerminalBash,
  VscTerminalCmd,
  VscTerminalPowershell,
  VscTextSize,
  VscThreeBars,
  VscTools,
  VscTrash,
  VscTriangleRight,
  VscUnlock,
  VscVm,
  VscWand,
  VscWatch,
  VscWholeWord,
  VscWindow,
  VscWordWrap,
  VscWorkspaceTrusted,
} from "react-icons/vsc";
// Heroicons
import {
  HiOutlineAcademicCap,
  HiOutlineBeaker,
  HiOutlineBolt,
  HiOutlineBookOpen,
  HiOutlineBriefcase,
  HiOutlineBuildingOffice,
  HiOutlineCalculator,
  HiOutlineChartBar,
  HiOutlineChartPie,
  HiOutlineChatBubbleLeftRight,
  HiOutlineClipboardDocument,
  HiOutlineCog6Tooth,
  HiOutlineCommandLine,
  HiOutlineCpuChip,
  HiOutlineCube,
  HiOutlineCurrencyDollar,
  HiOutlineDocumentText,
  HiOutlineFingerPrint,
  HiOutlineFire,
  HiOutlineFlag,
  HiOutlineGlobeAlt,
  HiOutlineHandRaised,
  HiOutlineHashtag,
  HiOutlineHeart,
  HiOutlineHome,
  HiOutlineIdentification,
  HiOutlineInbox,
  HiOutlineKey,
  HiOutlineLightBulb,
  HiOutlineLink,
  HiOutlineMagnifyingGlass,
  HiOutlineMap,
  HiOutlineMegaphone,
  HiOutlineMicrophone,
  HiOutlineMoon,
  HiOutlineMusicalNote,
  HiOutlinePaintBrush,
  HiOutlinePaperAirplane,
  HiOutlinePencil,
  HiOutlinePhone,
  HiOutlinePhoto,
  HiOutlinePlayCircle,
  HiOutlinePresentationChartLine,
  HiOutlinePuzzlePiece,
  HiOutlineQueueList,
  HiOutlineRectangleGroup,
  HiOutlineRocketLaunch,
  HiOutlineScale,
  HiOutlineServer,
  HiOutlineShieldCheck,
  HiOutlineShoppingCart,
  HiOutlineSparkles,
  HiOutlineSpeakerWave,
  HiOutlineStar,
  HiOutlineSun,
  HiOutlineTableCells,
  HiOutlineTag,
  HiOutlineTrophy,
  HiOutlineTv,
  HiOutlineUserGroup,
  HiOutlineVideoCamera,
  HiOutlineWallet,
  HiOutlineWrench,
} from "react-icons/hi2";
import { PiCalendarDotsLight, PiHandshakeLight, PiProhibitLight } from "react-icons/pi";
import {
  TbBrain,
  TbBrandOpenai,
  TbBulb,
  TbCalendarEvent,
  TbChartDots,
  TbCircleDashed,
  TbCloudComputing,
  TbCoin,
  TbColorSwatch,
  TbCrown,
  TbDiamond,
  TbDna,
  TbEaseInOut,
  TbFlask,
  TbFocusCentered,
  TbGauge,
  TbHeartHandshake,
  TbHexagons,
  TbHttpConnect,
  TbInfoHexagon,
  TbLanguage,
  TbLayoutDashboard,
  TbListCheck,
  TbMathFunction,
  TbMessageChatbot,
  TbMoodSmile,
  TbNetwork,
  TbNote,
  TbPalette,
  TbPigMoney,
  TbPlant,
  TbPresentation,
  TbProgressCheck,
  TbPuzzle2,
  TbReceipt,
  TbReportAnalytics,
  TbRobot,
  TbRoute,
  TbSchool,
  TbSection,
  TbServerCog,
  TbSitemap,
  TbSocial,
  TbSparkles,
  TbSpeakerphone,
  TbStatusChange,
  TbSubtask,
  TbTimeline,
  TbTopologyRing,
  TbUrgent,
  TbUserStar,
  TbVocabulary,
  TbWorldWww,
  TbWriting,
} from "react-icons/tb";
import type { IconType } from "react-icons";
import "./IconPicker.css";

// Available icons - organized by category
const CORE_PICKER_ICONS: Record<string, IconType> = {
  // General (Ci)
  microphone: CiMicrophoneOn,
  star: CiStar,
  heart: CiHeart,
  flag: CiFlag1,
  bookmark: CiBookmark,
  bullhorn: CiBullhorn,
  chat: CiChat1,
  pen: CiPen,
  user: CiUser,
  phone: CiPhone,
  mail: CiMail,
  calendar: PiCalendarDotsLight,
  dollar: CiDollar,
  trophy: CiTrophy,
  check: CiCircleCheck,
  hashtag: CiHashtag,
  globe: CiGlobe,
  cloud: CiCloud,
  database: CiDatabase,
  server: CiServer,
  lock: CiLock,
  settings: CiSettings,
  camera: CiCamera,
  clock: CiClock1,
  creditCard: CiCreditCard1,
  desktop: CiDesktop,
  file: CiFileOn,
  save: CiFloppyDisk,
  grid: CiGrid41,
  home: CiHome,
  image: CiImageOn,
  link: CiLink,
  location: CiLocationOn,
  medal: CiMedal,
  monitor: CiMonitor,
  music: CiMusicNote1,
  send: CiPaperplane,
  cart: CiShoppingCart,
  speaker: CiSpeaker,
  video: CiVideoOn,
  wallet: CiWallet,
  wifi: CiWifiOn,

  // Feather icons (technical/dev)
  terminal: FiTerminal,
  code: FiCode,
  cpu: FiCpu,
  zap: FiZap,
  layers: FiLayers,
  package: FiPackage,
  gitBranch: FiGitBranch,
  gitCommit: FiGitCommit,
  gitPr: FiGitPullRequest,
  tool: FiTool,
  shield: FiShield,
  activity: FiActivity,
  pieChart: FiPieChart,
  trending: FiTrendingUp,
  target: FiTarget,
  award: FiAward,
  box: FiBox,
  command: FiCommand,
  aperture: FiAperture,
  archive: FiArchive,
  barChart: FiBarChart,
  barChart2: FiBarChart2,
  battery: FiBattery,
  bell: FiBell,
  bluetooth: FiBluetooth,
  briefcase: FiBriefcase,
  fCamera: FiCamera,
  cast: FiCast,
  checkCircle: FiCheckCircle,
  clipboard: FiClipboard,
  fClock: FiClock,
  compass: FiCompass,
  copy: FiCopy,
  fCreditCard: FiCreditCard,
  crop: FiCrop,
  disc: FiDisc,
  download: FiDownload,
  droplet: FiDroplet,
  edit: FiEdit,
  externalLink: FiExternalLink,
  eye: FiEye,
  feather: FiFeather,
  fFile: FiFile,
  film: FiFilm,
  filter: FiFilter,
  folder: FiFolder,
  gift: FiGift,
  fGrid: FiGrid,
  hardDrive: FiHardDrive,
  headphones: FiHeadphones,
  fHeart: FiHeart,
  fHome: FiHome,
  fImage: FiImage,
  inbox: FiInbox,
  info: FiInfo,
  key: FiKey,
  lifeBuoy: FiLifeBuoy,
  fLink: FiLink,
  list: FiList,
  loader: FiLoader,
  map: FiMap,
  mapPin: FiMapPin,
  maximize: FiMaximize,
  messageCircle: FiMessageCircle,
  messageSquare: FiMessageSquare,
  mic: FiMic,
  fMonitor: FiMonitor,
  moon: FiMoon,
  moreHorizontal: FiMoreHorizontal,
  fMusic: FiMusic,
  navigation: FiNavigation,
  octagon: FiOctagon,
  paperclip: FiPaperclip,
  pause: FiPause,
  penTool: FiPenTool,
  percent: FiPercent,
  fPhone: FiPhone,
  play: FiPlay,
  plusCircle: FiPlusCircle,
  pocket: FiPocket,
  power: FiPower,
  printer: FiPrinter,
  radio: FiRadio,
  refreshCw: FiRefreshCw,
  repeat: FiRepeat,
  rotateCw: FiRotateCw,
  rss: FiRss,
  fSave: FiSave,
  scissors: FiScissors,
  search: FiSearch,
  fSend: FiSend,
  fServer: FiServer,
  fSettings: FiSettings,
  share: FiShare,
  shoppingBag: FiShoppingBag,
  shoppingCart: FiShoppingCart,
  sidebar: FiSidebar,
  sliders: FiSliders,
  smartphone: FiSmartphone,
  fSpeaker: FiSpeaker,
  fStar: FiStar,
  stopCircle: FiStopCircle,
  sun: FiSun,
  sunrise: FiSunrise,
  sunset: FiSunset,
  tablet: FiTablet,
  tag: FiTag,
  thermometer: FiThermometer,
  thumbsUp: FiThumbsUp,
  toggleLeft: FiToggleLeft,
  trash: FiTrash,
  truck: FiTruck,
  tv: FiTv,
  type: FiType,
  umbrella: FiUmbrella,
  unlock: FiUnlock,
  upload: FiUpload,
  fUser: FiUser,
  userCheck: FiUserCheck,
  users: FiUsers,
  fVideo: FiVideo,
  voicemail: FiVoicemail,
  volume: FiVolume2,
  watch: FiWatch,
  fWifi: FiWifi,
  wind: FiWind,
  xCircle: FiXCircle,
  zoomIn: FiZoomIn,
  circle: FiCircle,

  // Phosphor icons
  handshake: PiHandshakeLight,
  disqualified: PiProhibitLight,

  // VS Code icons
  debug: VscDebug,
  extensions: VscExtensions,
  beaker: VscBeaker,
  rocket: VscRocket,
  lightbulb: VscLightbulb,
  symbolClass: VscSymbolClass,
  symbolMethod: VscSymbolMethod,
  azure: VscAzure,
  bracketDot: VscBracketDot,
  broadcast: VscBroadcast,
  browser: VscBrowser,
  bug: VscBug,
  vCalendar: VscCalendar,
  callIncoming: VscCallIncoming,
  callOutgoing: VscCallOutgoing,
  checklist: VscChecklist,
  chip: VscChip,
  circuitBoard: VscCircuitBoard,
  vCloud: VscCloud,
  vCode: VscCode,
  coffee: VscCoffee,
  comment: VscComment,
  commentDiscussion: VscCommentDiscussion,
  copilot: VscCopilot,
  dashboard: VscDashboard,
  vDatabase: VscDatabase,
  debugAlt: VscDebugAlt,
  desktopDownload: VscDesktopDownload,
  deviceCamera: VscDeviceCameraVideo,
  vEdit: VscEdit,
  vFile: VscFile,
  fileCode: VscFileCode,
  filePdf: VscFilePdf,
  fileZip: VscFileZip,
  flame: VscFlame,
  vFolder: VscFolder,
  gear: VscGear,
  gist: VscGist,
  gitMerge: VscGitMerge,
  gitStash: VscGitStash,
  graph: VscGraph,
  graphLine: VscGraphLine,
  vHeart: VscHeart,
  vHome: VscHome,
  hubot: VscHubot,
  vInbox: VscInbox,
  issues: VscIssues,
  json: VscJson,
  vKey: VscKey,
  law: VscLaw,
  library: VscLibrary,
  vLink: VscLink,
  listFlat: VscListFlat,
  vLocation: VscLocation,
  vLock: VscLock,
  vMail: VscMail,
  megaphone: VscMegaphone,
  mention: VscMention,
  milestone: VscMilestone,
  mortarBoard: VscMortarBoard,
  vMusic: VscMusic,
  newFile: VscNewFile,
  note: VscNote,
  notebook: VscNotebook,
  organization: VscOrganization,
  output: VscOutput,
  vPackage: VscPackage,
  person: VscPerson,
  vPieChart: VscPieChart,
  pin: VscPin,
  pinned: VscPinned,
  vPlay: VscPlay,
  plug: VscPlug,
  preview: VscPreview,
  project: VscProject,
  pulse: VscPulse,
  question: VscQuestion,
  quote: VscQuote,
  radioTower: VscRadioTower,
  record: VscRecord,
  references: VscReferences,
  remote: VscRemote,
  repo: VscRepo,
  report: VscReport,
  requestChanges: VscRequestChanges,
  robot: VscRobot,
  ruby: VscRuby,
  vSave: VscSave,
  vSearch: VscSearch,
  vSend: VscSend,
  vServer: VscServer,
  settingsGear: VscSettingsGear,
  vShield: VscShield,
  sourceControl: VscSourceControl,
  sparkle: VscSparkle,
  splitHorizontal: VscSplitHorizontal,
  starFull: VscStarFull,
  symbolArray: VscSymbolArray,
  symbolBoolean: VscSymbolBoolean,
  symbolColor: VscSymbolColor,
  symbolConstant: VscSymbolConstant,
  symbolEnum: VscSymbolEnum,
  symbolEvent: VscSymbolEvent,
  symbolField: VscSymbolField,
  symbolFile: VscSymbolFile,
  symbolInterface: VscSymbolInterface,
  symbolKey: VscSymbolKey,
  symbolKeyword: VscSymbolKeyword,
  symbolMisc: VscSymbolMisc,
  symbolNamespace: VscSymbolNamespace,
  symbolNumeric: VscSymbolNumeric,
  symbolOperator: VscSymbolOperator,
  symbolParameter: VscSymbolParameter,
  symbolProperty: VscSymbolProperty,
  symbolRuler: VscSymbolRuler,
  symbolSnippet: VscSymbolSnippet,
  symbolString: VscSymbolString,
  symbolStructure: VscSymbolStructure,
  symbolVariable: VscSymbolVariable,
  sync: VscSync,
  table: VscTable,
  vTag: VscTag,
  vTarget: VscTarget,
  tasklist: VscTasklist,
  vTerminal: VscTerminal,
  terminalBash: VscTerminalBash,
  terminalCmd: VscTerminalCmd,
  terminalPowershell: VscTerminalPowershell,
  textSize: VscTextSize,
  threeBars: VscThreeBars,
  tools: VscTools,
  vTrash: VscTrash,
  triangleRight: VscTriangleRight,
  vUnlock: VscUnlock,
  vm: VscVm,
  wand: VscWand,
  vWatch: VscWatch,
  wholeWord: VscWholeWord,
  window: VscWindow,
  wordWrap: VscWordWrap,
  workspaceTrusted: VscWorkspaceTrusted,

  // Heroicons
  academicCap: HiOutlineAcademicCap,
  hBeaker: HiOutlineBeaker,
  bolt: HiOutlineBolt,
  bookOpen: HiOutlineBookOpen,
  hBriefcase: HiOutlineBriefcase,
  buildingOffice: HiOutlineBuildingOffice,
  calculator: HiOutlineCalculator,
  hChartBar: HiOutlineChartBar,
  hChartPie: HiOutlineChartPie,
  chatBubble: HiOutlineChatBubbleLeftRight,
  clipboardDocument: HiOutlineClipboardDocument,
  cog: HiOutlineCog6Tooth,
  commandLine: HiOutlineCommandLine,
  cpuChip: HiOutlineCpuChip,
  cube: HiOutlineCube,
  currencyDollar: HiOutlineCurrencyDollar,
  documentText: HiOutlineDocumentText,
  fingerPrint: HiOutlineFingerPrint,
  fire: HiOutlineFire,
  hFlag: HiOutlineFlag,
  globeAlt: HiOutlineGlobeAlt,
  handRaised: HiOutlineHandRaised,
  hHashtag: HiOutlineHashtag,
  hHeart: HiOutlineHeart,
  hHome: HiOutlineHome,
  identification: HiOutlineIdentification,
  hInbox: HiOutlineInbox,
  hKey: HiOutlineKey,
  hLightBulb: HiOutlineLightBulb,
  hLink: HiOutlineLink,
  magnifyingGlass: HiOutlineMagnifyingGlass,
  hMap: HiOutlineMap,
  hMegaphone: HiOutlineMegaphone,
  hMicrophone: HiOutlineMicrophone,
  hMoon: HiOutlineMoon,
  musicalNote: HiOutlineMusicalNote,
  paintBrush: HiOutlinePaintBrush,
  paperAirplane: HiOutlinePaperAirplane,
  pencil: HiOutlinePencil,
  hPhone: HiOutlinePhone,
  photo: HiOutlinePhoto,
  playCircle: HiOutlinePlayCircle,
  presentationChart: HiOutlinePresentationChartLine,
  puzzlePiece: HiOutlinePuzzlePiece,
  queueList: HiOutlineQueueList,
  rectangleGroup: HiOutlineRectangleGroup,
  rocketLaunch: HiOutlineRocketLaunch,
  scale: HiOutlineScale,
  hServer: HiOutlineServer,
  shieldCheck: HiOutlineShieldCheck,
  hShoppingCart: HiOutlineShoppingCart,
  sparkles: HiOutlineSparkles,
  speakerWave: HiOutlineSpeakerWave,
  hStar: HiOutlineStar,
  hSun: HiOutlineSun,
  tableCells: HiOutlineTableCells,
  hTag: HiOutlineTag,
  hTrophy: HiOutlineTrophy,
  hTv: HiOutlineTv,
  userGroup: HiOutlineUserGroup,
  videoCamera: HiOutlineVideoCamera,
  hWallet: HiOutlineWallet,
  wrench: HiOutlineWrench,

  // Languages & Frameworks (Si)
  react: SiReact,
  typescript: SiTypescript,
  javascript: SiJavascript,
  python: SiPython,
  rust: SiRust,
  go: SiGo,
  nodejs: SiNodedotjs,
  swift: SiSwift,
  vue: SiVuedotjs,
  angular: SiAngular,
  svelte: SiSvelte,
  nextjs: SiNextdotjs,
  nuxt: SiNuxtdotjs,
  php: SiPhp,
  siRuby: SiRuby,
  kotlin: SiKotlin,
  dart: SiDart,
  flutter: SiFlutter,

  // Infrastructure
  docker: SiDocker,
  kubernetes: SiKubernetes,
  aws: SiAmazonwebservices,
  gcp: SiGooglecloud,
  vercel: SiVercel,
  linux: SiLinux,
  electron: SiElectron,
  firebase: SiFirebase,
  supabase: SiSupabase,
  prisma: SiPrisma,
  terraform: SiTerraform,
  ansible: SiAnsible,
  jenkins: SiJenkins,
  circleci: SiCircleci,
  travisci: SiTravisci,
  nginx: SiNginx,
  cloudflare: SiCloudflare,
  fastly: SiFastly,
  digitalocean: SiDigitalocean,
  heroku: SiHeroku,
  render: SiRender,
  netlify: SiNetlify,
  railway: SiRailway,

  // Databases & Data
  postgres: SiPostgresql,
  mongodb: SiMongodb,
  redis: SiRedis,
  graphql: SiGraphql,
  kafka: SiApachekafka,
  rabbitmq: SiRabbitmq,
  elasticsearch: SiElasticsearch,
  kibana: SiKibana,

  // Monitoring & Analytics
  grafana: SiGrafana,
  prometheus: SiPrometheus,
  datadog: SiDatadog,
  sentry: SiSentry,
  googleAnalytics: SiGoogleanalytics,
  plausible: SiPlausibleanalytics,
  mixpanel: SiMixpanel,
  hotjar: SiHotjar,

  // Project Management
  jira: SiJira,
  confluence: SiConfluence,
  asana: SiAsana,
  trello: SiTrello,
  miro: SiMiro,
  airtable: SiAirtable,
  todoist: SiTodoist,

  // Design
  figma: SiFigma,
  sketch: SiSketch,
  invision: SiInvision,
  adobe: SiAdobe,
  blender: SiBlender,

  // Communication
  slack: SiSlack,
  discord: SiDiscord,
  zoom: SiZoom,
  telegram: SiTelegram,
  whatsapp: SiWhatsapp,
  intercom: SiIntercom,
  zendesk: SiZendesk,

  // CRM & Marketing
  salesforce: SiSalesforce,
  hubspot: SiHubspot,
  mailchimp: SiMailchimp,
  sendgrid: SiSendgrid,
  twilio: SiTwilio,

  // Auth & Identity
  auth0: SiAuth0,
  okta: SiOkta,

  // Platforms & Services
  apple: SiApple,
  android: SiAndroid,
  google: SiGoogle,
  meta: SiMeta,
  amazon: SiAmazon,
  anthropic: SiAnthropic,
  claude: SiClaude,
  github: SiGithub,
  gitlab: SiGitlab,
  bitbucket: SiBitbucket,
  notion: SiNotion,
  openai: SiOpenai,
  atlassian: SiAtlassian,
  linear: SiLinear,
  clickup: SiClickup,
  tailwind: SiTailwindcss,
  stripe: SiStripe,
  paypal: SiPaypal,
  zapier: SiZapier,
  webflow: SiWebflow,
  shopify: SiShopify,
  wordpress: SiWordpress,
  contentful: SiContentful,
  sanity: SiSanity,
  databricks: SiDatabricks,
  snowflake: SiSnowflake,
  oracle: SiOracle,

  // Workspace & Docs
  googleMeet: SiGooglemeet,
  googleCalendar: SiGooglecalendar,
  googleDocs: SiGoogledocs,
  googleSheets: SiGooglesheets,
  googleSlides: SiGoogleslides,
  canva: SiCanva,
  framer: SiFramer,

  // Social
  instagram: SiInstagram,
  facebook: SiFacebook,
  reddit: SiReddit,
  pinterest: SiPinterest,
  snapchat: SiSnapchat,
  tiktok: SiTiktok,
  threads: SiThreads,
  linkedin: SiLinkedin,
  x: SiX,
  youtube: SiYoutube,
  twitch: SiTwitch,
  spotify: SiSpotify,

  // Other
  netflix: SiNetflix,
  uber: SiUber,
  airbnb: SiAirbnb,
  tesla: SiTesla,
  samsung: SiSamsung,
  xiaomi: SiXiaomi,
  cisco: SiCisco,
  dell: SiDell,
  hp: SiHp,
  lenovo: SiLenovo,
  nvidia: SiNvidia,
  intel: SiIntel,
  dropbox: SiDropbox,
  evernote: SiEvernote,
  obsidian: SiObsidian,
  markdown: SiMarkdown,
  latex: SiLatex,

  // Data Science & ML
  jupyter: SiJupyter,
  anaconda: SiAnaconda,
  pandas: SiPandas,
  numpy: SiNumpy,
  scikitlearn: SiScikitlearn,
  tensorflow: SiTensorflow,
  pytorch: SiPytorch,
  keras: SiKeras,
  opencv: SiOpencv,
  huggingface: SiHuggingface,
  langchain: SiLangchain,

  // Gaming
  unity: SiUnity,
  unreal: SiUnrealengine,

  // Tabler icons (curated)
  tbBrain: TbBrain,
  tbBrandOpenai: TbBrandOpenai,
  tbBulb: TbBulb,
  tbCalendarEvent: TbCalendarEvent,
  tbChartDots: TbChartDots,
  tbCircleDashed: TbCircleDashed,
  tbCloudComputing: TbCloudComputing,
  tbCoin: TbCoin,
  tbColorSwatch: TbColorSwatch,
  tbCrown: TbCrown,
  tbDiamond: TbDiamond,
  tbDna: TbDna,
  tbEaseInOut: TbEaseInOut,
  tbFlask: TbFlask,
  tbFocusCentered: TbFocusCentered,
  tbGauge: TbGauge,
  tbHeartHandshake: TbHeartHandshake,
  tbHexagons: TbHexagons,
  tbHttpConnect: TbHttpConnect,
  tbInfoHexagon: TbInfoHexagon,
  tbLanguage: TbLanguage,
  tbLayoutDashboard: TbLayoutDashboard,
  tbListCheck: TbListCheck,
  tbMathFunction: TbMathFunction,
  tbMessageChatbot: TbMessageChatbot,
  tbMoodSmile: TbMoodSmile,
  tbNetwork: TbNetwork,
  tbNote: TbNote,
  tbPalette: TbPalette,
  tbPigMoney: TbPigMoney,
  tbPlant: TbPlant,
  tbPresentation: TbPresentation,
  tbProgressCheck: TbProgressCheck,
  tbPuzzle: TbPuzzle2,
  tbReceipt: TbReceipt,
  tbReportAnalytics: TbReportAnalytics,
  tbRobot: TbRobot,
  tbRoute: TbRoute,
  tbSchool: TbSchool,
  tbSection: TbSection,
  tbServerCog: TbServerCog,
  tbSitemap: TbSitemap,
  tbSocial: TbSocial,
  tbSparkles: TbSparkles,
  tbSpeakerphone: TbSpeakerphone,
  tbStatusChange: TbStatusChange,
  tbSubtask: TbSubtask,
  tbTimeline: TbTimeline,
  tbTopologyRing: TbTopologyRing,
  tbUrgent: TbUrgent,
  tbUserStar: TbUserStar,
  tbVocabulary: TbVocabulary,
  tbWorldWww: TbWorldWww,
  tbWriting: TbWriting,
};

export const PICKER_ICONS: Record<string, IconType> = CORE_PICKER_ICONS;

export const DEFAULT_ICON = "microphone";

const IconOption = memo(function IconOption({
  iconKey,
  Icon,
  isSelected,
  onClick,
  style,
}: {
  iconKey: string;
  Icon: IconType;
  isSelected: boolean;
  onClick: (key: string) => void;
  style?: React.CSSProperties;
}) {
  return (
    <button
      className={`icon-picker__option${isSelected ? " selected" : ""}`}
      onClick={(e) => {
        e.stopPropagation();
        onClick(iconKey);
      }}
      title={iconKey}
      style={style}
    >
      <Icon size={18} />
    </button>
  );
});

interface IconPickerProps {
  selectedIcon: string | null;
  onSelectIcon: (icon: string | null) => void;
  size?: number;
  /** Optional: pass a color key or hex to enable color picking mode */
  selectedColor?: string;
  /** Optional: callback when a color swatch is selected */
  onSelectColor?: (color: string) => void;
  /** Optional: map of color-key → hex for swatches */
  colorOptions?: Record<string, string>;
  disabled?: boolean;
}

export function IconPicker({
  selectedIcon,
  onSelectIcon,
  size = 16,
  selectedColor,
  onSelectColor,
  colorOptions,
  disabled,
}: IconPickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const gridWrapperRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const [dropdownStyle, setDropdownStyle] = useState<React.CSSProperties>({});

  // Filter icons based on search query
  const filteredIcons = useMemo(() => {
    if (!searchQuery.trim()) {
      return Object.entries(PICKER_ICONS);
    }
    const query = searchQuery.toLowerCase();
    return Object.entries(PICKER_ICONS).filter(([key]) =>
      key.toLowerCase().includes(query)
    );
  }, [searchQuery]);

  const updateDropdownPosition = () => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const DROPDOWN_HEIGHT = 400;
    const DROPDOWN_WIDTH = 296;
    const GAP = 4;
    const spaceBelow = window.innerHeight - rect.bottom - GAP;
    const spaceAbove = rect.top - GAP;
    const openAbove = spaceBelow < DROPDOWN_HEIGHT && spaceAbove > spaceBelow;
    const left = Math.min(rect.left, window.innerWidth - DROPDOWN_WIDTH - 8);
    setDropdownStyle({
      position: "fixed",
      top: openAbove ? undefined : rect.bottom + GAP,
      bottom: openAbove ? window.innerHeight - rect.top + GAP : undefined,
      left: Math.max(8, left),
      zIndex: 10000,
    });
  };

  // Position dropdown using fixed positioning to avoid overflow clipping
  useEffect(() => {
    if (!isOpen || !triggerRef.current) return;

    updateDropdownPosition();

    // Keep anchored while parent containers scroll or window resizes.
    const handleReposition = () => updateDropdownPosition();
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);

    return () => {
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [isOpen]);

  // Close picker when clicking outside or pressing Escape
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        pickerRef.current && !pickerRef.current.contains(e.target as Node) &&
        dropdownRef.current && !dropdownRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
        setSearchQuery("");
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsOpen(false);
        setSearchQuery("");
      }
    };
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKeyDown);
      // Focus search input when opening
      setTimeout(() => searchInputRef.current?.focus(), 0);
      return () => {
        document.removeEventListener("mousedown", handleClickOutside);
        document.removeEventListener("keydown", handleKeyDown);
      };
    }
  }, [isOpen]);

  // Scroll-fade gradients on grid
  useEffect(() => {
    const grid = gridRef.current;
    const wrapper = gridWrapperRef.current;
    if (!grid || !wrapper) return;
    const update = () => {
      const { scrollTop, scrollHeight, clientHeight } = grid;
      wrapper.classList.toggle("can-scroll-up", scrollTop > 2);
      wrapper.classList.toggle("can-scroll-down", scrollTop + clientHeight < scrollHeight - 2);
    };
    update();
    grid.addEventListener("scroll", update, { passive: true });
    const obs = new MutationObserver(update);
    obs.observe(grid, { childList: true });
    return () => {
      grid.removeEventListener("scroll", update);
      obs.disconnect();
    };
  }, [isOpen, filteredIcons]);

  const currentIconKey = selectedIcon || DEFAULT_ICON;
  const CurrentIcon = PICKER_ICONS[currentIconKey] || PICKER_ICONS[DEFAULT_ICON];

  const hasColor = selectedColor !== undefined && onSelectColor !== undefined && colorOptions !== undefined;
  const hex = hasColor ? (colorOptions[selectedColor!] ?? selectedColor ?? "#9ca3af") : undefined;

  const handleIconClick = useCallback((key: string) => {
    onSelectIcon(key);
    if (!hasColor) {
      setIsOpen(false);
      setSearchQuery("");
    }
  }, [onSelectIcon, hasColor]);

  return (
    <div className="icon-picker" ref={pickerRef}>
      <button
        ref={triggerRef}
        className={`icon-picker__trigger${hasColor ? " icon-picker__trigger--color" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          if (disabled) return;
          setIsOpen(!isOpen);
        }}
        disabled={disabled}
        title="Change icon"
        style={
          hasColor
            ? {
                background: `${hex}26`,
                color: hex,
                borderColor: isOpen ? hex : "transparent",
              }
            : undefined
        }
      >
        <CurrentIcon size={size} />
      </button>
      {isOpen && createPortal(
        <div ref={dropdownRef} className="icon-picker__dropdown" style={dropdownStyle}>
          {hasColor && (
            <>
              <div className="icon-picker__colors">
                {Object.entries(colorOptions!).map(([key, swatchHex]) => (
                  <button
                    key={key}
                    className={`icon-picker__swatch${selectedColor === key ? " selected" : ""}`}
                    style={{ background: swatchHex }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectColor!(key);
                    }}
                    title={key}
                  />
                ))}
              </div>
              <div className="icon-picker__divider" />
            </>
          )}
          <div className="icon-picker__search">
            <SearchIcon width={12} height={12} className="icon-picker__search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder="Search icons..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              className="icon-picker__search-input"
            />
          </div>
          <div className="icon-picker__grid-wrapper" ref={gridWrapperRef}>
            <div className="icon-picker__grid" ref={gridRef}>
              {filteredIcons.length === 0 ? (
                <div className="icon-picker__no-results">
                  No icons found
                </div>
              ) : (
                filteredIcons.map(([key, Icon]) => (
                  <IconOption
                    key={key}
                    iconKey={key}
                    Icon={Icon}
                    isSelected={currentIconKey === key}
                    onClick={handleIconClick}
                    style={
                      hasColor && currentIconKey === key
                        ? { background: hex, color: "#fff" }
                        : undefined
                    }
                  />
                ))
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

// Helper component to render an icon by key
export function PickerIcon({
  icon,
  size = 14,
  className,
}: {
  icon: string | null;
  size?: number;
  className?: string;
}) {
  const iconKey = icon || DEFAULT_ICON;
  const Icon = PICKER_ICONS[iconKey] || PICKER_ICONS[DEFAULT_ICON];
  return <Icon size={size} className={className} />;
}
