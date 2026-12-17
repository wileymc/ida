import type { ComponentType } from "react";
import {
  LuCalendarDays,
  LuChartNoAxesCombined,
  LuCrown,
  LuGamepad2,
  LuHouse,
  LuLibrary,
  LuListTodo,
  LuMessagesSquare,
  LuRadar,
  LuSettings,
  LuTelescope,
} from "react-icons/lu";
import { AccountIcon } from "../icons";
import type { NavSection } from "./LeftNav";

export const desktopTabIcons: Record<NavSection, ComponentType> = {
  home: LuHouse,
  sessions: LuCalendarDays,
  prospects: LuRadar,
  accounts: AccountIcon,
  tasks: LuListTodo,
  sources: LuLibrary,
  chat: LuTelescope,
  "talk-tracks": LuMessagesSquare,
  settings: LuSettings,
  analytics: LuChartNoAxesCombined,
  placeholder: LuGamepad2,
  admin: LuCrown,
};
