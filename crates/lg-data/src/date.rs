//! Dates as little-gatsby's `schema/date.ts` formats them, for the English compiled path only:
//! - `parse_canonical`: `parseCanonical`'s grammar (`YYYY-MM-DD[THH:mm[:ss[.SSS]]][Z]`);
//! - `Program`/`run`: `runFormat` with the getters of `CORE_FIELDS`/`ADVANCED_FIELDS`, on the
//!   same integer civil-date arithmetic, for times in [MIN_TIME, MAX_TIME) (years 1000-9999);
//! - `iso_string`: `Date#toISOString()` for years 0-9999.
//! Everything else (another string shape, an out-of-range time) is the caller's FALLBACK.

const DAY: i64 = 86_400_000;
pub const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
pub const WEEKDAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];
const DAYS_IN_MONTH: [i64; 12] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/// days since 1970-01-01 of a proleptic Gregorian date (month 1-12)
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let year = if m <= 2 { y - 1 } else { y };
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// (year, month 1-12, day) of a day count
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

pub const MIN_TIME: f64 = -30610224000000.0; // Date.UTC(1000, 0, 1)
pub const MAX_TIME: f64 = 253402300800000.0; // Date.UTC(10000, 0, 1)

fn digits(s: &[u8], from: usize, len: usize) -> i64 {
    let mut n = 0i64;
    for i in from..from + len {
        let c = s[i];
        if !c.is_ascii_digit() {
            return -1;
        }
        n = n * 10 + (c - b'0') as i64;
    }
    n
}

/// `parseCanonical`: Some(time) for a canonical shape (NaN when out of range), None otherwise.
pub fn parse_canonical(s: &[u8]) -> Option<f64> {
    let mut end = s.len();
    if end > 16 && s[end - 1] == b'Z' {
        end -= 1;
    }
    if end != 10 && end != 16 && end != 19 && end != 23 {
        return None;
    }
    if s[4] != b'-' || s[7] != b'-' {
        return None;
    }
    let y = digits(s, 0, 4);
    let mo = digits(s, 5, 2);
    let d = digits(s, 8, 2);
    let (mut h, mut mi, mut sec, mut ms) = (0, 0, 0, 0);
    if end > 10 {
        if s[10] != b'T' || s[13] != b':' {
            return None;
        }
        h = digits(s, 11, 2);
        mi = digits(s, 14, 2);
        if end > 16 {
            if s[16] != b':' {
                return None;
            }
            sec = digits(s, 17, 2);
            if end > 19 {
                if s[19] != b'.' {
                    return None;
                }
                ms = digits(s, 20, 3);
            }
        }
    }
    if (y | mo | d | h | mi | sec | ms) < 0 {
        return None;
    }
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let next_day = h == 24 && mi == 0 && sec == 0 && ms == 0;
    if mo < 1
        || mo > 12
        || d < 1
        || d > (if mo == 2 && leap {
            29
        } else {
            DAYS_IN_MONTH[(mo - 1) as usize]
        })
    {
        return Some(f64::NAN);
    }
    if (h > 23 && !next_day) || mi > 59 || sec > 59 {
        return Some(f64::NAN);
    }
    Some((days_from_civil(y, mo, d) * DAY + ((h * 60 + mi) * 60 + sec) * 1000 + ms) as f64)
}

fn pad2(n: i64, out: &mut Vec<u8>) {
    out.push(b'0' + (n / 10 % 10) as u8);
    out.push(b'0' + (n % 10) as u8);
}

/// `Date#toISOString()` (false: a year outside 0-9999, written differently by JS)
pub fn iso_string(time: f64, out: &mut Vec<u8>) -> bool {
    if !time.is_finite() {
        return false;
    }
    let t = time as i64;
    let days = t.div_euclid(DAY);
    let mut r = t.rem_euclid(DAY);
    let (y, m, d) = civil_from_days(days);
    if !(0..=9999).contains(&y) {
        return false;
    }
    let ms = r % 1000;
    r /= 1000;
    let s = r % 60;
    r /= 60;
    let mi = r % 60;
    let h = r / 60;
    out.push(b'"');
    pad2(y / 100, out);
    pad2(y % 100, out);
    out.push(b'-');
    pad2(m, out);
    out.push(b'-');
    pad2(d, out);
    out.push(b'T');
    pad2(h, out);
    out.push(b':');
    pad2(mi, out);
    out.push(b':');
    pad2(s, out);
    out.push(b'.');
    out.push(b'0' + (ms / 100) as u8);
    pad2(ms % 100, out);
    out.extend_from_slice(b"Z\"");
    true
}

/// a getter of `CORE_FIELDS` / `ADVANCED_FIELDS`
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tok {
    Yy,
    Yyyy,
    M,
    Mm,
    Mmm,
    Mmmm,
    D,
    Dd,
    Do,
    Wd,
    Wd2,
    Wd3,
    Wd4,
    H,
    Hh,
    H12,
    Hh12,
    K,
    Kk,
    Am,
    AmUpper,
    Min,
    MinMin,
    S,
    Ss,
    Sss,
    Z,
    Zz,
    Q,
    Week,
    Week2,
    WeekOrd,
    IsoWeek,
    IsoWeek2,
    WeekYear,
    IsoWeekYear,
    UnixS,
    UnixMs,
}

impl Tok {
    pub fn parse(t: &str) -> Option<Tok> {
        use Tok::*;
        Some(match t {
            "YY" => Yy,
            "YYYY" => Yyyy,
            "M" => M,
            "MM" => Mm,
            "MMM" => Mmm,
            "MMMM" => Mmmm,
            "D" => D,
            "DD" => Dd,
            "Do" => Do,
            "d" => Wd,
            "dd" => Wd2,
            "ddd" => Wd3,
            "dddd" => Wd4,
            "H" => H,
            "HH" => Hh,
            "h" => H12,
            "hh" => Hh12,
            "k" => K,
            "kk" => Kk,
            "a" => Am,
            "A" => AmUpper,
            "m" => Min,
            "mm" => MinMin,
            "s" => S,
            "ss" => Ss,
            "SSS" => Sss,
            "Z" => Z,
            "ZZ" => Zz,
            "Q" => Q,
            "w" => Week,
            "ww" => Week2,
            "wo" => WeekOrd,
            "W" => IsoWeek,
            "WW" => IsoWeek2,
            "gggg" => WeekYear,
            "GGGG" => IsoWeekYear,
            "X" => UnixS,
            "x" => UnixMs,
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Part {
    Lit(Box<[u8]>),
    Get(Tok),
}

pub type Program = Vec<Part>;

/// the UTC fields of the time being formatted (runFormat's `f`)
struct F {
    time: i64,
    days: i64,
    y: i64,
    m: i64,
    d: i64,
    w: i64,
    h: i64,
    mi: i64,
    s: i64,
    ms: i64,
}

fn weekday_of(days: i64) -> i64 {
    ((days + 4) % 7 + 7) % 7
}
fn year_of(days: i64) -> i64 {
    civil_from_days(days).0
}
fn utc(y: i64, m0: i64, d: i64) -> i64 {
    days_from_civil(y, m0 + 1, d) * DAY
}

fn week_number(f: &F) -> i64 {
    if f.m == 11 && f.d > 25 && utc(f.y + 1, 0, 1) < (f.days - f.w + 7) * DAY - 1 {
        return 1;
    }
    let jan1 = utc(f.y, 0, 1);
    let first_sunday = jan1 - weekday_of(jan1 / DAY) * DAY;
    // Math.ceil((time - (firstSunday - 1)) / 6048e5)
    let num = f.time - (first_sunday - 1);
    let wk = 604_800_000;
    num.div_euclid(wk) + if num.rem_euclid(wk) != 0 { 1 } else { 0 }
}

fn iso_thursday(f: &F) -> i64 {
    f.days + 4 - (if f.w == 0 { 7 } else { f.w })
}

fn iso_week_number(f: &F) -> i64 {
    let thursday = iso_thursday(f);
    let jan1 = utc(year_of(thursday), 0, 1) / DAY;
    let jw = weekday_of(jan1);
    let jan1_weekday = if jw == 0 { 7 } else { jw };
    let first_thursday = jan1 + 4 - jan1_weekday + if jan1_weekday > 4 { 7 } else { 0 };
    (thursday - first_thursday) / 7 + 1
}

fn ordinal(n: i64, out: &mut Vec<u8>) {
    crate::json::push_int(n, out);
    let v = n % 100;
    let s = ["th", "st", "nd", "rd"];
    let i = (v - 20) % 10;
    let suffix = if (0..4).contains(&i) && i > 0 {
        s[i as usize]
    } else if (1..4).contains(&v) {
        s[v as usize]
    } else {
        s[0]
    };
    out.extend_from_slice(suffix.as_bytes());
}

/// `runFormat`: false when the time is outside [MIN_TIME, MAX_TIME)
pub fn run(program: &[Part], time: f64, out: &mut Vec<u8>) -> bool {
    if !(time >= MIN_TIME && time < MAX_TIME) {
        return false;
    }
    let time = time as i64;
    let days = time.div_euclid(DAY);
    let mut t = time - days * DAY;
    let ms = t % 1000;
    t /= 1000;
    let s = t % 60;
    t /= 60;
    let mi = t % 60;
    let h = t / 60;
    let (y, m1, d) = civil_from_days(days);
    let f = F {
        time,
        days,
        y,
        m: m1 - 1,
        d,
        w: weekday_of(days),
        h,
        mi,
        s,
        ms,
    };
    let int = |n: i64, out: &mut Vec<u8>| crate::json::push_int(n, out);
    for part in program {
        match part {
            Part::Lit(l) => out.extend_from_slice(l),
            Part::Get(tok) => match tok {
                Tok::Yy => pad2(f.y % 100, out),
                Tok::Yyyy => int(f.y, out),
                Tok::M => int(f.m + 1, out),
                Tok::Mm => pad2(f.m + 1, out),
                Tok::Mmm => out.extend_from_slice(&MONTHS[f.m as usize].as_bytes()[..3]),
                Tok::Mmmm => out.extend_from_slice(MONTHS[f.m as usize].as_bytes()),
                Tok::D => int(f.d, out),
                Tok::Dd => pad2(f.d, out),
                Tok::Do => ordinal(f.d, out),
                Tok::Wd => int(f.w, out),
                Tok::Wd2 => out.extend_from_slice(&WEEKDAYS[f.w as usize].as_bytes()[..2]),
                Tok::Wd3 => out.extend_from_slice(&WEEKDAYS[f.w as usize].as_bytes()[..3]),
                Tok::Wd4 => out.extend_from_slice(WEEKDAYS[f.w as usize].as_bytes()),
                Tok::H => int(f.h, out),
                Tok::Hh => pad2(f.h, out),
                Tok::H12 => int(if f.h % 12 == 0 { 12 } else { f.h % 12 }, out),
                Tok::Hh12 => pad2(if f.h % 12 == 0 { 12 } else { f.h % 12 }, out),
                Tok::K => int(if f.h == 0 { 24 } else { f.h }, out),
                Tok::Kk => pad2(if f.h == 0 { 24 } else { f.h }, out),
                Tok::Am => out.extend_from_slice(if f.h < 12 { b"am" } else { b"pm" }),
                Tok::AmUpper => out.extend_from_slice(if f.h < 12 { b"AM" } else { b"PM" }),
                Tok::Min => int(f.mi, out),
                Tok::MinMin => pad2(f.mi, out),
                Tok::S => int(f.s, out),
                Tok::Ss => pad2(f.s, out),
                Tok::Sss => {
                    out.push(b'0' + (f.ms / 100) as u8);
                    pad2(f.ms % 100, out)
                }
                Tok::Z => out.extend_from_slice(b"+00:00"),
                Tok::Zz => out.extend_from_slice(b"+0000"),
                Tok::Q => int((f.m + 1 + 2) / 3, out),
                Tok::Week => int(week_number(&f), out),
                Tok::Week2 => pad2(week_number(&f), out),
                Tok::WeekOrd => ordinal(week_number(&f), out),
                Tok::IsoWeek => int(iso_week_number(&f), out),
                Tok::IsoWeek2 => pad2(iso_week_number(&f), out),
                Tok::WeekYear => {
                    let w = week_number(&f);
                    int(
                        if w == 1 && f.m == 11 {
                            f.y + 1
                        } else if f.m == 0 && w >= 52 {
                            f.y - 1
                        } else {
                            f.y
                        },
                        out,
                    )
                }
                Tok::IsoWeekYear => int(year_of(iso_thursday(&f)), out),
                Tok::UnixS => int(f.time.div_euclid(1000), out),
                Tok::UnixMs => int(f.time, out),
            },
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fmt(p: &[Part], t: f64) -> String {
        let mut o = Vec::new();
        assert!(run(p, t, &mut o));
        String::from_utf8(o).unwrap()
    }

    #[test]
    fn canonical() {
        assert_eq!(
            parse_canonical(b"2015-01-01T00:00:00.000Z"),
            Some(1420070400000.0)
        );
        assert_eq!(parse_canonical(b"2015-01-01"), Some(1420070400000.0));
        assert_eq!(parse_canonical(b"2015-01-01T10:30"), Some(1420108200000.0));
        assert!(parse_canonical(b"2015-02-30").unwrap().is_nan());
        assert_eq!(
            parse_canonical(b"2015-01-01T24:00"),
            Some(1420070400000.0 + 86400000.0)
        );
        assert_eq!(parse_canonical(b"2015-01-01Z"), None);
        assert_eq!(parse_canonical(b"2015/01/01"), None);
        assert_eq!(parse_canonical(b"20150101"), None);
        assert_eq!(days_from_civil(1000, 1, 1) * DAY, MIN_TIME as i64);
        assert_eq!(days_from_civil(10000, 1, 1) * DAY, MAX_TIME as i64);
    }

    #[test]
    fn formats() {
        let p = vec![
            Part::Get(Tok::Mmmm),
            Part::Lit(b" ".to_vec().into()),
            Part::Get(Tok::Dd),
            Part::Lit(b", ".to_vec().into()),
            Part::Get(Tok::Yyyy),
        ];
        assert_eq!(fmt(&p, 1420070400000.0), "January 01, 2015");
        let p = vec![
            Part::Get(Tok::Do),
            Part::Lit(b" ".to_vec().into()),
            Part::Get(Tok::Wd4),
        ];
        assert_eq!(
            fmt(&p, 1420070400000.0 + 21.0 * 86400000.0),
            "22nd Thursday"
        );
        let mut o = Vec::new();
        assert!(iso_string(1420070400123.0, &mut o));
        assert_eq!(o, b"\"2015-01-01T00:00:00.123Z\"");
        assert!(!run(&p, MAX_TIME, &mut o));
    }
}
