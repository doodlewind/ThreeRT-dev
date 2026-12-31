//! A project may use a deep link to select something in its own catalogue.
//! Consume the original address before the guest sees boot. Never forward
//! a query, user-supplied URL, file path, unrelated id or host parameter.

pub fn selection<'a>(link: &'a str, game: &str) -> Option<&'a str> {
    if !game.starts_with("github.com/") || game.split('/').count() != 3 {
        return None;
    }
    let address = link.strip_prefix("threert://")?;
    let target = address.get(..game.len())?;
    let key = address.get(game.len()..)?.strip_prefix("/open/")?;
    if !target.eq_ignore_ascii_case(game) || key.len() > 195 {
        return None;
    }
    let words = key.split('/');
    if words.clone().count() > 4 {
        return None;
    }
    for word in words {
        if word.is_empty()
            || word.len() > 48
            || word.starts_with('-')
            || !word
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return None;
        }
    }
    Some(key)
}

pub fn strip(boot: &mut serde_json::Map<String, serde_json::Value>) {
    let link = boot.remove("openLink");
    boot.remove("openEntry");
    if let Some(key) = link
        .as_ref()
        .and_then(|v| v.as_str())
        .zip(boot.get("saves").and_then(|s| s["game"].as_str()))
        .and_then(|(link, game)| selection(link, game))
    {
        boot.insert("openEntry".to_string(), key.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn entries_are_opaque_catalog_keys_for_one_project() {
        let id = "github.com/Studio/Gallery";
        let prefix = "threert://github.com/studio/gallery/open/";
        let key = "art/2026/show-1";
        for game in ["github.com/open/pics", "github.com/studio/open"] {
            let link = format!("threert://{game}/open/{key}");
            assert_eq!(selection(&link, game), Some(key));
        }
        assert_eq!(selection(&format!("{prefix}{key}"), id), Some(key));
        for bad in [
            "",
            "/port",
            "x/",
            "a//b",
            "../x",
            "http://x",
            "ab%2fc",
            "x?foo",
            "x#x",
            "x\\z",
            "a/b/c/d/e",
            "UPPER",
            "x\n",
            "-v",
            &"a".repeat(49),
        ] {
            assert_eq!(selection(&format!("{prefix}{bad}"), id), None, "{bad}");
        }
        let link = format!("{prefix}{key}");
        assert_eq!(selection(&link, "github.com/studio/another"), None);
        assert_eq!(
            selection("https://github.com/studio/gallery/open/x", id),
            None
        );
        for (who, expected) in [(id, json!(key)), ("other", json!(null))] {
            let mut boot = json!({"saves":{"game":who},"openLink":link,"openEntry":"forged"});
            strip(boot.as_object_mut().unwrap());
            assert!(boot.get("openLink").is_none());
            assert_eq!(boot["openEntry"], expected);
        }
    }
}
