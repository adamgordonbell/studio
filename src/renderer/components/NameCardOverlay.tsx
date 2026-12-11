import React from "react";
import { Img, staticFile, useVideoConfig } from "remotion";
import { useTheme } from "../ThemeContext";
import { useTransition } from "../utils";

/** Name card overlay: Logo/avatar + stacked bars with name/title.
 *  Slides in from left, holds, slides out to left.
 *  pos="top" moves it off the bottom edge (for bottom subtitles); logo="none" drops the logo/avatar; no title drops the title bar. */
export const NameCardOverlay: React.FC<{
  name: string;
  title: string;
  durationMs: number;
  logo?: string;
  pos?: "top";
}> = ({ name, title, durationMs, logo = "brand/logo.png", pos }) => {
  const showLogo = logo !== "none";
  const edge: React.CSSProperties = pos === "top" ? { top: 40 } : { bottom: 0 };
  const theme = useTheme();
  const { width } = useVideoConfig();
  const narrow = width < 800;

  const { style } = useTransition(durationMs, {
    enter: "slide-left",
    exit: "slide-left",
    slidePercent: 100,
  });

  if (narrow) {
    return (
      <div
        style={{
          position: "absolute",
          ...edge,
          left: 0,
          right: 0,
          pointerEvents: "none",
          ...style,
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            padding: "20px 0",
            boxShadow: "0 4px 20px rgba(0,0,0,0.5)",
          }}
        >
          {showLogo && logo && (
            <div
              style={{
                width: 80,
                height: 80,
                marginBottom: 12,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                filter: "drop-shadow(0 4px 12px rgba(0,0,0,0.4))",
              }}
            >
              <Img src={staticFile(logo)} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
            </div>
          )}
          <div
            style={{
              backgroundColor: theme.primary,
              color: "white",
              fontSize: 36,
              fontFamily: "Montserrat, sans-serif",
              fontWeight: 900,
              padding: "12px 32px",
              textAlign: "center",
              width: "100%",
            }}
          >
            {name}
          </div>
          {title && (
            <div
              style={{
                backgroundColor: "#FFFFFF",
                color: theme.primary,
                fontSize: 28,
                fontFamily: "Montserrat, sans-serif",
                fontWeight: 700,
                padding: "10px 32px",
                textAlign: "center",
                width: "100%",
              }}
            >
              {title}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        position: "absolute",
        ...edge,
        left: 0,
        pointerEvents: "none",
        ...style,
      }}
    >
      <div
        style={{
          position: "relative",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Logo or fallback avatar */}
        {!showLogo ? null : logo ? (
          <div
            style={{
              position: "absolute",
              bottom: 10,
              left: 10,
              width: 180,
              height: 180,
              zIndex: 2,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              filter: "drop-shadow(0 4px 12px rgba(0,0,0,0.4))",
            }}
          >
            <Img src={staticFile(logo)} style={{ width: "100%", height: "100%", objectFit: "contain" }} />
          </div>
        ) : (
          <div
            style={{
              position: "absolute",
              bottom: -20,
              left: 0,
              width: 200,
              height: 220,
              borderRadius: "50%",
              backgroundColor: "#00D4D4",
              border: "10px solid #FF6B9D",
              zIndex: 2,
              boxShadow: "0 4px 16px rgba(0,0,0,0.4)",
            }}
          />
        )}

        {/* Stacked bars with wider horizontal coverage */}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            paddingLeft: showLogo ? 220 : 0,
            boxShadow: "0 4px 20px rgba(0,0,0,0.5)",
          }}
        >
          {/* Name bar */}
          <div
            style={{
              backgroundColor: theme.primary,
              color: "white",
              fontSize: 62,
              fontFamily: "Montserrat, sans-serif",
              fontWeight: 900,
              padding: "24px 300px 24px 40px",
              whiteSpace: "nowrap",
            }}
          >
            {name}
          </div>
          {/* Title bar */}
          {title && (
            <div
              style={{
                backgroundColor: "#FFFFFF",
                color: theme.primary,
                fontSize: 46,
                fontFamily: "Montserrat, sans-serif",
                fontWeight: 700,
                padding: "20px 300px 20px 40px",
                display: "flex",
                alignItems: "center",
                gap: 16,
                whiteSpace: "nowrap",
              }}
            >
              <span>{title}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
