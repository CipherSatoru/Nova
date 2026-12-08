// The wake phrase, "Hey Nova": a port of WakeWord in voice/main.swift (keep the two in step). A greeting, then the
// name, at the start of something said (the text's start or after a sentence end), or a direct standalone "Nova"
// callout (not inside a sentence). Near-misses Parakeet commonly outputs on short clips count too ("Hey No va",
// "Hey Novas", "Hey Nola", "a Nova", "Heyova"). The name can be the user's own; when Nova, stray sentences like
// "Nova is great" still never wake it.

const GREETINGS: [&str; 17] = ["hey", "hi", "hay", "heya", "hiya", "okay", "ok", "hello", "yo", "ay", "ey", "eh", "ah", "oh", "a", "um", "uh"];
const DEFAULT_NAMES: [&str; 21] = [
    "nova", "novah", "novo", "noah", "nover", "noa", "novva", "noba", "novas", "knowva", "noava",
    "nola", "noma", "nowa", "neva", "nuva", "ova", "nava", "nove", "novuh", "noover",
];
// Words that indicate someone is talking *about* Nova in the third person ("Nova is great", "Nova was running"),
// not directly addressing her ("Nova open YouTube", "Nova stop", "Nova what time is it").
const THIRD_PERSON_VERBS: [&str; 30] = [
    "is", "was", "are", "were", "has", "had", "does", "did", "would", "could", "should",
    "seems", "looks", "sounds", "means", "works", "runs", "uses", "went", "got", "made",
    "said", "told", "keeps", "needs", "wants", "lets", "isnt", "wasnt", "doesnt",
];

pub struct WakeWord {
    names: Vec<String>,
    /// The chosen name ("Friday"); None for the default, Nova.
    custom: Option<String>,
}

impl Default for WakeWord {
    fn default() -> Self {
        WakeWord { names: DEFAULT_NAMES.map(String::from).to_vec(), custom: None }
    }
}

/// A word of the text, lowercased without apostrophes ("Nova's" -> "novas"), and where it sits (byte offsets).
pub struct Token {
    pub word: String,
    pub start: usize,
    pub end: usize,
}

pub struct Scan {
    pub rest: Option<String>,
    pub distance: Option<usize>,
}

impl WakeWord {
    pub fn custom(&self) -> Option<&str> {
        self.custom.as_deref()
    }

    /// Sets the name after the greeting; None, "" or Nova goes back to Nova. Letters only, 4 to 20 of them (the
    /// rule in sidecar/wakename.mjs); anything else is refused (returns false) and the name stays as it was.
    pub fn set_name(&mut self, raw: Option<&str>) -> bool {
        let w: String = raw.unwrap_or("").to_lowercase().chars().filter(|c| c.is_alphabetic()).collect();
        if w.is_empty() || DEFAULT_NAMES.contains(&w.as_str()) {
            *self = WakeWord::default();
            return true;
        }
        let n = w.chars().count();
        if !(4..=20).contains(&n) {
            return false;
        }
        let mut cs = w.chars();
        self.custom = cs.next().map(|f| f.to_uppercase().chain(cs).collect());
        self.names = vec![w];
        true
    }

    /// Whether a heard word (within the allowed edits) is shaped like the name: shares the starting sound or matches an alias.
    fn plausible(&self, heard: &str) -> bool {
        self.names.iter().any(|n| heard == n || (heard.chars().next() == n.chars().next() && heard.chars().count() + 1 >= n.chars().count()))
    }

    /// Edits allowed for the next word (one fewer for two words joined). A short name must be heard exactly ("Nova"
    /// mustn't take "Nora"); 6 or 7 letters (Nova) allow one edit, longer ones two.
    fn allowed_edits(&self) -> i64 {
        let n = self.names.first().map_or(0, |n| n.chars().count());
        if n >= 8 {
            2
        } else if n >= 6 {
            1
        } else {
            0
        }
    }

    /// What was said after the phrase ("" if nothing yet), or None when the phrase isn't there.
    pub fn match_rest(&self, text: &str) -> Option<String> {
        self.scan(text).rest
    }

    /// The match, plus the closest name's edit distance after a greeting (None if no greeting).
    pub fn scan(&self, text: &str) -> Scan {
        let words = tokens(text);
        let mut closest: Option<usize> = None;
        for i in 0..words.len() {
            let w = &words[i];
            let before = &text[if i == 0 { 0 } else { words[i - 1].end }..w.start];
            // Up to two stray words may come first ("um", "okay", a cough heard as "the"); live text rarely has a full stop.
            let at_start = i <= 2 || before.contains(['.', '?', '!']);
            // Single merged word such as "heynova", "hinova", "oknova", "yonova", "anova".
            if at_start {
                for g in ["hey", "hi", "hay", "heya", "hiya", "okay", "ok", "yo", "ay", "ey", "eh", "oh", "a"] {
                    if let Some(tail) = w.word.strip_prefix(g) {
                        if !tail.is_empty() {
                            let d = self.distance(tail);
                            closest = Some(closest.map_or(d, |c| c.min(d)));
                            if (d as i64) <= self.allowed_edits() && self.plausible(tail) {
                                let rest = text[w.end..].trim_start_matches(|c: char| !c.is_alphanumeric());
                                return Scan { rest: Some(rest.trim().to_string()), distance: Some(d) };
                            }
                        }
                    }
                }
            }
            if i + 1 >= words.len() {
                continue;
            }
            if !GREETINGS.contains(&w.word.as_str()) {
                continue;
            }
            // Spaces, comma, or hyphen/dash between greeting and name ("Hey, Nova", "Hey-Nova", "Hey Nova").
            if !text[w.end..words[i + 1].start].chars().all(|c| matches!(c, ' ' | ',' | '-' | '\u{2013}' | '\u{2014}')) {
                continue;
            }
            let mut candidates = vec![(words[i + 1].word.clone(), words[i + 1].end, self.allowed_edits())];
            // Split in two ("Hey no va", "Hey know va"): never drop allowed edits below 0.
            if i + 2 < words.len() {
                candidates.push((words[i + 1].word.clone() + &words[i + 2].word, words[i + 2].end, (self.allowed_edits() - 1).max(0)));
            }
            for (name, end, allowed) in candidates {
                let d = self.distance(&name);
                closest = Some(closest.map_or(d, |c| c.min(d)));
                if (d as i64) <= allowed && self.plausible(&name) && at_start {
                    let rest = text[end..].trim_start_matches(|c: char| !c.is_alphanumeric());
                    return Scan { rest: Some(rest.trim().to_string()), distance: Some(d) };
                }
            }
        }
        // Effortless direct address without needing "Hey": "Nova", "Nova, open Safari", "Nova open YouTube",
        // or split "No va open YouTube" — while ignoring third-person mentions like "Nova is great".
        if self.custom.is_none() && !words.is_empty() {
            let mut matched_end: Option<(usize, usize)> = None;
            let w0 = &words[0];
            if DEFAULT_NAMES.contains(&w0.word.as_str()) && w0.word != "ova" {
                matched_end = Some((w0.end, 1));
            } else if words.len() >= 2 {
                let pair = format!("{}{}", w0.word, words[1].word);
                if DEFAULT_NAMES.contains(&pair.as_str()) && pair != "ova" {
                    matched_end = Some((words[1].end, 2));
                }
            }
            if let Some((end, next_idx)) = matched_end {
                let is_third_person = words.get(next_idx).is_some_and(|nw| THIRD_PERSON_VERBS.contains(&nw.word.as_str()));
                let has_vocative_punct = words.get(next_idx).is_some_and(|nw| text[end..nw.start].contains([',', '!', '?']));
                if next_idx >= words.len() || has_vocative_punct || !is_third_person {
                    let rest = text[end..].trim_start_matches(|c: char| !c.is_alphanumeric());
                    return Scan { rest: Some(rest.trim().to_string()), distance: Some(0) };
                }
            }
        }
        Scan { rest: None, distance: closest }
    }

    fn distance(&self, word: &str) -> usize {
        self.names.iter().map(|n| edits(word, n)).min().unwrap_or(usize::MAX)
    }
}

/// What follows the first n words of the text: the wake phrase as first heard, once a later reading of it no longer
/// matches ("Hey Jervis" revised to "Hey Jer vis"), so it still isn't sent as part of the request.
pub fn dropping(n: usize, text: &str) -> String {
    if n == 0 {
        return text.to_string();
    }
    let words = tokens(text);
    match words.get(n) {
        Some(w) => text[w.start..].trim().to_string(),
        None => String::new(),
    }
}

pub fn tokens(text: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    let push = |s: usize, e: usize, out: &mut Vec<Token>| {
        let w: String = text[s..e].to_lowercase().chars().filter(|&c| c != '\'' && c != '\u{2019}').collect();
        if !w.is_empty() {
            out.push(Token { word: w, start: s, end: e });
        }
    };
    for (i, c) in text.char_indices() {
        let in_word = c.is_alphanumeric() || ((c == '\'' || c == '\u{2019}') && start.is_some());
        if in_word {
            start.get_or_insert(i);
        } else if let Some(s) = start.take() {
            push(s, i, &mut out);
        }
    }
    if let Some(s) = start {
        push(s, text.len(), &mut out);
    }
    out
}

fn edits(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.is_empty() || b.is_empty() {
        return a.len().max(b.len());
    }
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = prev.clone();
    for i in 1..=a.len() {
        cur[0] = i;
        for j in 1..=b.len() {
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + usize::from(a[i - 1] != b[j - 1]));
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    // The cases from `voice --test-wake` (voice/main.swift).
    fn check(w: &WakeWord, text: &str, want: Option<&str>) {
        assert_eq!(w.match_rest(text).as_deref(), want, "{text:?}");
    }

    #[test]
    fn the_phrase_and_its_near_misses() {
        let w = WakeWord::default();
        for (text, want) in [
            ("Hey Nova", Some("")),
            ("Hey Nova, open Safari.", Some("open Safari.")),
            ("Okay Nova, check my calendar", Some("check my calendar")),
            ("Hey Noah, check my calendar", Some("check my calendar")),
            ("hey nova open safari", Some("open safari")),
            ("Hey, Nova.", Some("")),
            ("Hi Nova what time is it?", Some("what time is it?")),
            ("Hey Nora, open Notes", None),
            ("Hey Novas, open Notes", Some("open Notes")),
            ("Hey Nov", None),
            ("Hey No va, hello", Some("hello")),
            ("Hey Jars", None),
            ("Heyova", Some("")),
            ("Hey Nola, what time is it?", Some("what time is it?")),
            ("a Nova open Firefox", Some("open Firefox")),
            ("Nova", Some("")),
            ("Nova, what time is it?", Some("what time is it?")),
            ("Nova open YouTube", Some("open YouTube")),
            ("Nova stop", Some("stop")),
            ("Hey-Nova open Mail", Some("open Mail")),
            ("Yo Nova check my calendar", Some("check my calendar")),
            ("No va open Firefox", Some("open Firefox")),
            ("Nova was running fast", None),
            ("That's it. Hey Nova, open Mail", Some("open Mail")),
            ("HEY NOVA! What's on today?", Some("What's on today?")),
            ("Hey Nova\u{2019} open notes", Some("open notes")),
            ("Hey Travis", None),
            ("Hey Service", None),
            ("Hey Harvey", None),
            ("Hey jars is ready", None),
            ("Nova is great", None),
            ("I told him hey Nova", None),
            ("Um hey Nova, open Mail", Some("open Mail")),
            ("Okay, hi Nova", Some("")),
            ("The hey Nova what time is it", Some("what time is it")),
            ("So I said hey Nova", None),
            ("Hey there", None),
            ("Hey", None),
            ("Hey. Nova", None),
            ("", None),
        ] {
            check(&w, text, want);
        }
    }

    #[test]
    fn dropping_takes_the_first_words_off() {
        assert_eq!(dropping(2, "Hey Jervis, what time is it?"), "what time is it?");
        assert_eq!(dropping(2, "Hey Jervis"), "");
        assert_eq!(dropping(3, "Um hey Jervis open Mail"), "open Mail");
        assert_eq!(dropping(0, "open Mail"), "open Mail");
    }

    #[test]
    fn a_name_of_the_users_own() {
        let mut w = WakeWord::default();
        assert!(!w.set_name(Some("Bob")));
        assert!(!w.set_name(Some("a really very long name for this")));
        assert!(w.set_name(Some("Friday")));
        assert_eq!(w.custom(), Some("Friday"));
        for (text, want) in [
            ("Hey Friday", Some("")),
            ("Hey Friday, open Safari.", Some("open Safari.")),
            ("hi friday what time is it", Some("what time is it")),
            ("Hey Fryday, open Notes", Some("open Notes")),
            ("Hey Fri day, hello", Some("hello")),
            ("Hey Monday", None),
            ("Hey Nova", None),
            ("Friday is great", None),
            ("I told him hey Friday", None),
        ] {
            check(&w, text, want);
        }
        assert!(w.set_name(Some("Nova")));
        check(&w, "Hey Nova, play music", Some("play music"));
        check(&w, "Hey Nora", None);
        assert!(w.set_name(Some("Nova")), "the default's own name");
        assert_eq!(w.custom(), None);
        assert!(w.set_name(Some("")));
        assert_eq!(w.custom(), None);
        check(&w, "Hey Nova, open Mail", Some("open Mail"));
        check(&w, "Hey Friday", None);
        assert!(w.set_name(None));
    }
}
