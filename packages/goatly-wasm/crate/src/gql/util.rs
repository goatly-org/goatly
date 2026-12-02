//! graphql-js' message helpers (`jsutils/`): `didYouMean`, `suggestionList`, `naturalCompare`.
//! Names are ASCII (GraphQL names), so lower-casing is ASCII lower-casing.

use std::cmp::Ordering;

const MAX_SUGGESTIONS: usize = 5;

/// graphql-js' `didYouMean(suggestions)` / `didYouMean(subMessage, suggestions)`: "" or
/// ` Did you mean "a", "b", or "c"?`
pub fn did_you_mean<S: AsRef<[u8]>>(sub_message: Option<&str>, suggestions: &[S]) -> String {
    let quoted: Vec<String> = suggestions
        .iter()
        .map(|s| format!("\"{}\"", String::from_utf8_lossy(s.as_ref())))
        .collect();
    let mut message = String::from(" Did you mean ");
    if let Some(sub) = sub_message {
        message.push_str(sub);
        message.push(' ');
    }
    match quoted.len() {
        0 => return String::new(),
        1 => return format!("{message}{}?", quoted[0]),
        2 => return format!("{message}{} or {}?", quoted[0], quoted[1]),
        _ => {}
    }
    let mut selected: Vec<String> = quoted.into_iter().take(MAX_SUGGESTIONS).collect();
    let last = selected.pop().unwrap_or_default();
    format!("{message}{}, or {last}?", selected.join(", "))
}

/// graphql-js' `suggestionList(input, options)`: the options close to `input`, closest first
pub fn suggestion_list<S: AsRef<[u8]>>(input: &[u8], options: &[S]) -> Vec<Vec<u8>> {
    let threshold = (input.len() as f64 * 0.4).floor() as usize + 1;
    let lower_input: Vec<u8> = input.to_ascii_lowercase();
    // (an object keyed by option in graphql-js: a repeated option counts once, with its last
    // distance; integer-like keys come first in ascending order, then insertion order – the sort
    // below decides the order anyway, being total on distinct strings)
    let mut found: Vec<(Vec<u8>, usize)> = Vec::new();
    for option in options {
        let option = option.as_ref();
        if let Some(d) = measure(input, &lower_input, option, threshold) {
            match found.iter_mut().find(|(o, _)| o == option) {
                Some(e) => e.1 = d,
                None => found.push((option.to_vec(), d)),
            }
        }
    }
    found.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| natural_compare(&a.0, &b.0)));
    found.into_iter().map(|(o, _)| o).collect()
}

/// graphql-js' LexicalDistance.measure (Damerau-Levenshtein, a case change counting as one edit)
fn measure(input: &[u8], lower_input: &[u8], option: &[u8], threshold: usize) -> Option<usize> {
    if input == option {
        return Some(0);
    }
    let lower_option = option.to_ascii_lowercase();
    if lower_input == &lower_option[..] {
        return Some(1);
    }
    let (a, b): (&[u8], &[u8]) = if lower_option.len() < lower_input.len() {
        (lower_input, &lower_option)
    } else {
        (&lower_option, lower_input)
    };
    let (al, bl) = (a.len(), b.len());
    if al - bl > threshold {
        return None;
    }
    let mut rows = vec![vec![0usize; bl + 1]; 3];
    for (j, cell) in rows[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=al {
        let up = (i - 1) % 3;
        let cur = i % 3;
        rows[cur][0] = i;
        let mut smallest = i;
        for j in 1..=bl {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            let mut cell = (rows[up][j] + 1)
                .min(rows[cur][j - 1] + 1)
                .min(rows[up][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                cell = cell.min(rows[(i - 2) % 3][j - 2] + 1);
            }
            if cell < smallest {
                smallest = cell;
            }
            rows[cur][j] = cell;
        }
        if smallest > threshold {
            return None;
        }
    }
    let d = rows[al % 3][bl];
    if d <= threshold {
        Some(d)
    } else {
        None
    }
}

/// graphql-js' naturalCompare
pub fn natural_compare(a: &[u8], b: &[u8]) -> Ordering {
    let digit = |c: Option<&u8>| matches!(c, Some(b'0'..=b'9'));
    let (mut ai, mut bi) = (0, 0);
    while ai < a.len() && bi < b.len() {
        let (ac, bc) = (a[ai], b[bi]);
        if ac.is_ascii_digit() && bc.is_ascii_digit() {
            let mut an: f64 = 0.0;
            loop {
                an = an * 10.0 + (a[ai] - b'0') as f64;
                ai += 1;
                if !(digit(a.get(ai)) && an > 0.0) {
                    break;
                }
            }
            let mut bn: f64 = 0.0;
            loop {
                bn = bn * 10.0 + (b[bi] - b'0') as f64;
                bi += 1;
                if !(digit(b.get(bi)) && bn > 0.0) {
                    break;
                }
            }
            if an < bn {
                return Ordering::Less;
            }
            if an > bn {
                return Ordering::Greater;
            }
        } else {
            if ac < bc {
                return Ordering::Less;
            }
            if ac > bc {
                return Ordering::Greater;
            }
            ai += 1;
            bi += 1;
        }
    }
    a.len().cmp(&b.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestions() {
        assert_eq!(did_you_mean::<&str>(None, &[]), "");
        assert_eq!(did_you_mean(None, &["a"]), " Did you mean \"a\"?");
        assert_eq!(
            did_you_mean(None, &["a", "b"]),
            " Did you mean \"a\" or \"b\"?"
        );
        assert_eq!(
            did_you_mean(Some("the enum value"), &["a", "b", "c", "d", "e", "f"]),
            " Did you mean the enum value \"a\", \"b\", \"c\", \"d\", or \"e\"?"
        );
        assert_eq!(
            suggestion_list(b"titel", &["title", "slug", "Title", "titles"]),
            vec![b"Title".to_vec(), b"title".to_vec(), b"titles".to_vec()]
        );
        assert_eq!(natural_compare(b"a2", b"a10"), Ordering::Less);
    }
}
