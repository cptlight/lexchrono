//! Free, public research lookup for the Case Room's Evidence Requests area.
//!
//! Only general research terms are sent to OpenAlex. The command is invoked by
//! an explicit user action, never by an agent on its own. Results are leads, not
//! admitted evidence; the UI labels them accordingly.

use std::time::Duration;

use reqwest::Url;
use serde::Serialize;
use serde_json::Value;

const OPENALEX: &str = "https://api.openalex.org/works";
const MAX_QUERY_CHARS: usize = 240;
const MAX_ABSTRACT_CHARS: usize = 1400;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchHit {
    pub title: String,
    pub authors: String,
    pub year: Option<i32>,
    pub venue: String,
    pub doi: Option<String>,
    pub url: Option<String>,
    pub abstract_text: String,
    pub cited_by: u64,
    pub source: String,
}

#[tauri::command]
pub async fn research_search(query: String, limit: usize) -> Result<Vec<ResearchHit>, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err("Enter a research topic first.".to_string());
    }
    if query.chars().count() > MAX_QUERY_CHARS {
        return Err(format!("Keep the research topic under {MAX_QUERY_CHARS} characters.").to_string());
    }
    let limit = limit.clamp(1, 20);
    tauri::async_runtime::spawn_blocking(move || search_blocking(&query, limit))
        .await
        .map_err(|error| format!("Research task failed: {error}"))?
}

fn search_blocking(query: &str, limit: usize) -> Result<Vec<ResearchHit>, String> {
    let url = Url::parse_with_params(
        OPENALEX,
        &[
            ("search", query),
            ("per-page", &limit.to_string()),
            ("sort", "publication_date:desc"),
            ("mailto", "hello@tcpcore.org"),
        ],
    )
    .map_err(|error| format!("Could not build the research query: {error}"))?;
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(25))
        .user_agent("LexChrono/2.5 research")
        .build()
        .map_err(|error| format!("Could not start research: {error}"))?;
    let response = client
        .get(url)
        .send()
        .map_err(|error| format!("Research lookup failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("Research service returned HTTP {}.", response.status().as_u16()));
    }
    let body: Value = response
        .json()
        .map_err(|error| format!("Research service returned invalid data: {error}"))?;
    let results = body
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(results.iter().filter_map(parse_hit).collect())
}

fn parse_hit(value: &Value) -> Option<ResearchHit> {
    let title = value.get("display_name")?.as_str()?.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let year = value.get("publication_year").and_then(Value::as_i64).map(|year| year as i32);
    let doi = value
        .get("doi")
        .and_then(Value::as_str)
        .map(|doi| doi.trim_start_matches("https://doi.org/").to_string());
    let url = value
        .get("primary_location")
        .and_then(|location| location.get("landing_page_url"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or_else(|| value.get("doi").and_then(Value::as_str).map(ToOwned::to_owned));
    let venue = value
        .get("primary_location")
        .and_then(|location| location.get("source"))
        .and_then(|source| source.get("display_name"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let authors = value
        .get("authorships")
        .and_then(Value::as_array)
        .map(|authorships| {
            authorships
                .iter()
                .take(4)
                .filter_map(|authorship| {
                    authorship
                        .get("author")
                        .and_then(|author| author.get("display_name"))
                        .and_then(Value::as_str)
                })
                .collect::<Vec<&str>>()
                .join("; ")
        })
        .unwrap_or_default();
    let abstract_text = value
        .get("abstract_inverted_index")
        .and_then(reconstruct_abstract)
        .unwrap_or_default();
    let cited_by = value.get("cited_by_count").and_then(Value::as_u64).unwrap_or(0);
    Some(ResearchHit {
        title,
        authors,
        year,
        venue,
        doi,
        url,
        abstract_text,
        cited_by,
        source: "OpenAlex".to_string(),
    })
}

fn reconstruct_abstract(index: &Value) -> Option<String> {
    let object = index.as_object()?;
    let mut words: Vec<(usize, &str)> = Vec::new();
    for (word, positions) in object {
        for position in positions.as_array().into_iter().flatten() {
            if let Some(position) = position.as_u64() {
                words.push((position as usize, word.as_str()));
            }
        }
    }
    if words.is_empty() {
        return None;
    }
    words.sort_by_key(|(position, _)| *position);
    let mut text = words
        .into_iter()
        .map(|(_, word)| word)
        .collect::<Vec<&str>>()
        .join(" ");
    if text.chars().count() > MAX_ABSTRACT_CHARS {
        text = text.chars().take(MAX_ABSTRACT_CHARS).collect::<String>() + "…";
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abstract_reconstruction_orders_positions() {
        let index = serde_json::json!({"world": [1], "hello": [0]});
        assert_eq!(reconstruct_abstract(&index).as_deref(), Some("hello world"));
    }

    #[test]
    fn parse_hit_requires_title() {
        assert!(parse_hit(&serde_json::json!({})).is_none());
        assert!(parse_hit(&serde_json::json!({"display_name": "A study"})).is_some());
    }
}
