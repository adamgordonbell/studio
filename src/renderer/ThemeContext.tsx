import React from "react";
import type { Theme } from "../types/timeline";
import { DEFAULT_THEME } from "../themes";

const ThemeContext = React.createContext<Theme>(DEFAULT_THEME);

export const ThemeProvider: React.FC<{ theme: Theme; children: React.ReactNode }> = ({ theme, children }) => (
  <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>
);

export function useTheme(): Theme {
  return React.useContext(ThemeContext);
}
