//! The renderer's modules, shared by its two programs so that both draw a frame with the same code:
//! `studio-render` (src/main.rs), the export, and `studio-preview` (src/bin/studio-preview), the player window.
pub mod color;
pub mod decode;
pub mod draw;
pub mod drawlist;
pub mod effects;
pub mod encode;
pub mod fonts;
pub mod gpu;
pub mod layers;
pub mod needs;
pub mod overlay;
pub mod path;
pub mod smear;
pub mod stroke;
pub mod text;
pub mod r#type;
#[cfg(target_os = "macos")]
pub mod vt;
pub mod zoomblur;
