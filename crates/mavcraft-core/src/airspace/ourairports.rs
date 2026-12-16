//! OurAirports `airports.csv` (public domain, <https://ourairports.com/data/>).

use super::Airport;

/// Where the file is published.
pub const URL: &str = "https://davidmegginson.github.io/ourairports-data/airports.csv";

/// Split one CSV line (RFC 4180 quoting; fields hold no line breaks in this file).
fn fields(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                cur.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => out.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    out.push(cur);
    out
}

/// Parse the whole file. Closed fields and balloon ports are left out.
pub fn parse(csv: &str) -> Result<Vec<Airport>, String> {
    let mut lines = csv.lines();
    let head = fields(
        lines
            .next()
            .ok_or("empty file")?
            .trim_start_matches('\u{feff}'),
    );
    let col = |name: &str| {
        head.iter()
            .position(|h| h == name)
            .ok_or_else(|| format!("no column {name}"))
    };
    let (ident, kind, name, lat, lon, elev, country, iata, icao) = (
        col("ident")?,
        col("type")?,
        col("name")?,
        col("latitude_deg")?,
        col("longitude_deg")?,
        col("elevation_ft")?,
        col("iso_country")?,
        col("iata_code")?,
        col("icao_code").ok(),
    );
    let mut out = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let f = fields(line);
        let get = |i: usize| f.get(i).map(|s| s.as_str()).unwrap_or("");
        let kind = match get(kind) {
            "large_airport" => "large",
            "medium_airport" => "medium",
            "small_airport" => "small",
            "heliport" => "heliport",
            "seaplane_base" => "seaplane",
            _ => continue,
        };
        let (Ok(la), Ok(lo)) = (get(lat).parse::<f64>(), get(lon).parse::<f64>()) else {
            continue;
        };
        if !(-90.0..=90.0).contains(&la) || !(-180.0..=180.0).contains(&lo) {
            continue;
        }
        let code = icao
            .map(get)
            .filter(|s| !s.is_empty())
            .unwrap_or(get(ident));
        out.push(Airport {
            ident: code.to_string(),
            name: get(name).to_string(),
            kind: kind.to_string(),
            lat: la,
            lon: lo,
            elev_m: get(elev).parse::<f64>().ok().map(|ft| ft * super::FT),
            iata: get(iata).to_string(),
            country: get(country).to_string(),
        });
    }
    if out.is_empty() {
        return Err("no airports in the file".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#""id","ident","type","name","latitude_deg","longitude_deg","elevation_ft","continent","iso_country","iso_region","municipality","scheduled_service","icao_code","iata_code","gps_code","local_code","home_link","wikipedia_link","keywords"
2502,"ENGM","large_airport","Oslo Airport, Gardermoen",60.193901,11.1004,681,"EU","NO","NO-32","Oslo","yes","ENGM","OSL","ENGM",,"https://avinor.no","",
6523,"00A","heliport","Total ""RF"" Heliport",40.070985,-74.933689,11,"NA","US","US-PA","Bensalem","no",,,"K00A","00A",,,
1,"XXXX","closed","Gone",1,2,,"EU","NO",,,"no",,,,,,,
2,"BAD","small_airport","No position",,,,"EU","NO",,,"no",,,,,,,
"#;

    #[test]
    fn parses_quoted_rows_and_skips_closed() {
        let a = parse(SAMPLE).unwrap();
        assert_eq!(a.len(), 2);
        assert_eq!(a[0].ident, "ENGM");
        assert_eq!(a[0].name, "Oslo Airport, Gardermoen");
        assert_eq!(a[0].kind, "large");
        assert_eq!(a[0].iata, "OSL");
        assert!((a[0].elev_m.unwrap() - 207.57).abs() < 0.1);
        assert_eq!(a[1].name, "Total \"RF\" Heliport");
        assert_eq!(a[1].ident, "00A");
        assert_eq!(a[1].kind, "heliport");
        assert_eq!(a[1].rank(), 0);
    }

    #[test]
    fn reads_crlf_files() {
        let a = parse(&SAMPLE.replace('\n', "\r\n")).unwrap();
        assert_eq!(a.len(), 2);
        assert_eq!(a[1].country, "US");
        assert_eq!(a[0].elev_m, parse(SAMPLE).unwrap()[0].elev_m);
    }

    #[test]
    fn rejects_other_files() {
        assert!(parse("a,b,c\n1,2,3\n").is_err());
    }
}
