import { useTheme as useFoundationTheme } from "../../packages/ui/src/useTheme";
import { setWindowTheme } from "../lib/platform";
export { DEFAULT_THEME } from "../../packages/ui/src/useTheme";
export type { Theme } from "../../packages/ui/src/useTheme";
export function useTheme() { return useFoundationTheme(setWindowTheme); }
