import React from "react";
import type { Theme } from "../types/timeline";
import { ThemeProvider } from "./ThemeContext";

export const CompositionThemeProvider: React.FC<{
  theme: Theme;
  children: React.ReactNode;
}> = ({ theme, children }) => {
  return <ThemeProvider theme={theme}>{children}</ThemeProvider>;
};
