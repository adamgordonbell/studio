//! CSS colours as the compositions write them: #rgb, #rrggbb, #rrggbbaa, rgb(), rgba(), a few names.
use skia_safe::Color4f;

pub fn parse(s: &str) -> Color4f {
    let s = s.trim();
    let c = |r: f32, g: f32, b: f32, a: f32| Color4f::new(r / 255.0, g / 255.0, b / 255.0, a);
    if let Some(h) = s.strip_prefix('#') {
        let v = |i: usize, n: usize| u8::from_str_radix(&h[i..i + n], 16).unwrap_or(0) as f32;
        return match h.len() {
            3 | 4 => c(
                v(0, 1) * 17.0,
                v(1, 1) * 17.0,
                v(2, 1) * 17.0,
                if h.len() == 4 { v(3, 1) * 17.0 / 255.0 } else { 1.0 },
            ),
            6 => c(v(0, 2), v(2, 2), v(4, 2), 1.0),
            8 => c(v(0, 2), v(2, 2), v(4, 2), v(6, 2) / 255.0),
            _ => c(0.0, 0.0, 0.0, 1.0),
        };
    }
    if let Some(open) = s.find('(') {
        let inner = s[open + 1..].trim_end_matches(')');
        let n: Vec<f32> = inner
            .split(|ch: char| ch == ',' || ch == '/' || ch.is_whitespace())
            .filter(|p| !p.is_empty())
            .map(|p| match p.strip_suffix('%') {
                Some(pc) => pc.parse::<f32>().unwrap_or(0.0) / 100.0,
                None => p.parse().unwrap_or(0.0),
            })
            .collect();
        if n.len() >= 3 {
            return c(n[0], n[1], n[2], n.get(3).copied().unwrap_or(1.0));
        }
    }
    match s {
        "white" => c(255.0, 255.0, 255.0, 1.0),
        "transparent" => c(0.0, 0.0, 0.0, 0.0),
        _ => c(0.0, 0.0, 0.0, 1.0),
    }
}

#[cfg(test)]
mod tests {
    use super::parse;
    #[test]
    fn forms() {
        assert_eq!(parse("#121212"), skia_safe::Color4f::new(18.0 / 255.0, 18.0 / 255.0, 18.0 / 255.0, 1.0));
        assert_eq!(parse("#fff").r, 1.0);
        assert_eq!(parse("rgba(255,255,255,0.15)").a, 0.15);
        assert_eq!(parse("rgba(10, 10, 14, 0.8)").b, 14.0 / 255.0);
        assert_eq!(parse("rgb(0 0 0 / 50%)").a, 0.5);
        assert_eq!(parse("white").g, 1.0);
    }
}
