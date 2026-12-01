//! Native, fully offline OCR for exhibit images.
//!
//! The heavy lifting is delegated to the OS text-recognition stack:
//!
//! * macOS — `Vision` (`VNRecognizeTextRequest` on a `CGImage` decoded by
//!   AppKit's `NSImage`).
//! * Windows — `Windows.Media.Ocr` (`OcrEngine` fed by a `SoftwareBitmap`
//!   decoded from an in-memory stream).
//!
//! Everything else returns a descriptive error; there is intentionally no
//! network or cloud fallback so exhibits never leave the machine.

use std::path::{Component, Path, PathBuf};

use base64::Engine as _;

/// Run on-device OCR over the encoded bytes of an image (PNG / JPEG / TIFF /
/// WebP / BMP — whatever the platform image decoders understand).
///
/// Returns the recognized text with one line per detected text block, in
/// top-to-bottom reading order. An image without any text returns `""`.
pub fn ocr_image_bytes(bytes: &[u8], language: Option<&str>) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("image data is empty".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        macos::ocr_image_bytes(bytes, language)
    }

    #[cfg(target_os = "windows")]
    {
        windows_ocr::ocr_image_bytes(bytes, language)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = bytes;
        Err("OCR is only supported on macOS and Windows".to_string())
    }
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/// OCR an image that lives inside the currently open case folder.
///
/// `relative_path` is resolved against `folder_path` after rejecting anything
/// that could escape the case folder (absolute paths, drive/UNC prefixes and
/// `..` components).
#[tauri::command]
pub fn ocr_image_file_blocking(
    folder_path: String,
    relative_path: String,
    language: Option<String>,
) -> Result<String, String> {
    let path = resolve_case_relative_path(&folder_path, &relative_path)?;
    let bytes = std::fs::read(&path)
        .map_err(|error| format!("could not read image file {}: {error}", path.display()))?;
    ocr_image_bytes(&bytes, language.as_deref())
}

/// Async wrapper for single-image file OCR: native OCR must not block the UI/IPC thread.
#[tauri::command]
pub async fn ocr_image_file(
    folder_path: String,
    relative_path: String,
    language: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ocr_image_file_blocking(folder_path, relative_path, language)
    })
    .await
    .map_err(|error| format!("OCR task failed: {error}"))?
}

/// OCR a PNG supplied by the frontend as a base64 string.
///
/// Accepts both a bare base64 payload and a `data:image/...;base64,` data URL;
/// whitespace/newlines inside the payload are ignored.
#[tauri::command]
pub fn ocr_image_png_blocking(
    png_base64: String,
    language: Option<String>,
) -> Result<String, String> {
    let payload = png_base64.trim();
    if payload.is_empty() {
        return Err("image data is empty".to_string());
    }

    let encoded = strip_data_url_prefix(payload)?;
    let compact: String = encoded
        .chars()
        .filter(|character| !character.is_ascii_whitespace())
        .collect();
    if compact.is_empty() {
        return Err("image data is empty".to_string());
    }

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|error| format!("invalid base64 image data: {error}"))?;
    ocr_image_bytes(&bytes, language.as_deref())
}


/// Async wrapper for base64 PNG OCR (scanned PDF pages, tooling).
#[tauri::command]
pub async fn ocr_image_png(
    png_base64: String,
    language: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ocr_image_png_blocking(png_base64, language))
        .await
        .map_err(|error| format!("OCR task failed: {error}"))?
}
/// Reject empty / absolute / traversing relative paths and join them onto the
/// case folder. Only plain normal components are accepted.
fn resolve_case_relative_path(folder_path: &str, relative_path: &str) -> Result<PathBuf, String> {
    let folder = folder_path.trim();
    if folder.is_empty() {
        return Err("folder path is empty".to_string());
    }
    let relative = relative_path.trim();
    if relative.is_empty() {
        return Err("relative path is empty".to_string());
    }

    let relative_path = Path::new(relative);
    if relative_path.is_absolute() {
        return Err("relative path must not be absolute".to_string());
    }

    let mut safe = PathBuf::new();
    for component in relative_path.components() {
        match component {
            Component::Normal(part) => {
                if part.is_empty() {
                    return Err("relative path contains an empty component".to_string());
                }
                safe.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir => {
                return Err("relative path must not contain '..'".to_string());
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err("relative path must not be absolute".to_string());
            }
        }
    }

    if safe.as_os_str().is_empty() {
        return Err("relative path is empty".to_string());
    }

    Ok(Path::new(folder).join(safe))
}

/// Strip an optional `data:image/...;base64,` prefix, returning the payload.
fn strip_data_url_prefix(payload: &str) -> Result<&str, String> {
    if !payload.starts_with("data:") {
        return Ok(payload);
    }
    let (metadata, data) = payload
        .split_once(',')
        .ok_or_else(|| "malformed image data URL".to_string())?;
    if !metadata.ends_with(";base64") {
        return Err("image data URL is not base64 encoded".to_string());
    }
    if data.trim().is_empty() {
        return Err("image data is empty".to_string());
    }
    Ok(data)
}

/* ------------------------------------------------------------------ */
/* macOS / Vision                                                      */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "macos")]
mod macos {
    use objc2::rc::autoreleasepool;
    use objc2::runtime::AnyObject;
    use objc2::AllocAnyThread;
    use objc2_app_kit::NSImage;
    use objc2_foundation::{NSArray, NSData, NSDictionary, NSString};
    use objc2_vision::{
        VNImageOption, VNImageRequestHandler, VNRecognizeTextRequest, VNRequest,
        VNRequestTextRecognitionLevel,
    };

    pub fn ocr_image_bytes(bytes: &[u8], language: Option<&str>) -> Result<String, String> {
        // Vision/AppKit hand out autoreleased objects; drain them per call so
        // long import batches do not accumulate memory on the worker thread.
        autoreleasepool(|_pool| recognize(bytes, language))
    }

    fn recognize(bytes: &[u8], language: Option<&str>) -> Result<String, String> {
        let data = NSData::with_bytes(bytes);
        let image = NSImage::initWithData(NSImage::alloc(), &data)
            .ok_or_else(|| "could not decode image data".to_string())?;

        // `CGImageForProposedRect` returns a CGImage in the image's native
        // orientation; passing a null rect asks AppKit for the full image.
        let cg_image = unsafe {
            image.CGImageForProposedRect_context_hints(std::ptr::null_mut(), None, None)
        }
        .ok_or_else(|| "could not create a CGImage from the decoded image".to_string())?;

        let request = VNRecognizeTextRequest::new();
        request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
        request.setUsesLanguageCorrection(true);
        if let Some(language) = language {
            let language = NSString::from_str(language);
            let languages = NSArray::from_slice(&[language.as_ref()]);
            request.setRecognitionLanguages(&languages);
        }

        let options = NSDictionary::<VNImageOption, AnyObject>::new();
        let handler = unsafe {
            VNImageRequestHandler::initWithCGImage_options(
                VNImageRequestHandler::alloc(),
                &cg_image,
                &options,
            )
        };

        let request_ref: &VNRequest = &request;
        let requests = NSArray::from_slice(&[request_ref]);
        handler
            .performRequests_error(&requests)
            .map_err(|_| "Vision text recognition failed".to_string())?;

        let mut lines: Vec<(f64, String)> = Vec::new();
        if let Some(results) = request.results() {
            for observation in results.iter() {
                // Vision normalizes bounding boxes with the origin in the
                // bottom-left corner, so a larger `y` is higher on the page.
                let origin_y = unsafe { observation.boundingBox() }.origin.y;
                let text = observation
                    .topCandidates(1)
                    .iter()
                    .next()
                    .map(|candidate| candidate.string().to_string())
                    .unwrap_or_default();
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    lines.push((origin_y, trimmed.to_string()));
                }
            }
        }

        // Top-to-bottom reading order.
        lines.sort_by(|left, right| {
            right
                .0
                .partial_cmp(&left.0)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        Ok(lines
            .into_iter()
            .map(|(_, text)| text)
            .collect::<Vec<String>>()
            .join("\n"))
    }
}

/* ------------------------------------------------------------------ */
/* Windows / Windows.Media.Ocr                                         */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
mod windows_ocr {
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

    /// WinRT OCR needs an initialized COM apartment on every worker thread.
    /// Without this the WinRT async `.join()` can stall the calling thread.
    fn ensure_apartment() {
        thread_local! {
            static INIT: () = unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            };
        }
        INIT.with(|_| {});
    }

    fn context_error(context: &str, error: windows::core::Error) -> String {
        format!("{context}: {error}")
    }

    pub fn ocr_image_bytes(bytes: &[u8], language: Option<&str>) -> Result<String, String> {
        ensure_apartment();
        let stream = InMemoryRandomAccessStream::new()
            .map_err(|error| context_error("could not create the image stream", error))?;

        let writer = DataWriter::CreateDataWriter(&stream)
            .map_err(|error| context_error("could not create the image writer", error))?;
        writer
            .WriteBytes(bytes)
            .map_err(|error| context_error("could not buffer the image bytes", error))?;
        writer
            .StoreAsync()
            .and_then(|operation| operation.join())
            .map_err(|error| context_error("could not store the image bytes", error))?;
        writer
            .FlushAsync()
            .and_then(|operation| operation.join())
            .map_err(|error| context_error("could not flush the image bytes", error))?;
        let _ = writer.DetachStream();

        stream
            .Seek(0)
            .map_err(|error| context_error("could not rewind the image stream", error))?;

        let decoder = BitmapDecoder::CreateAsync(&stream)
            .and_then(|operation| operation.join())
            .map_err(|error| context_error("could not decode the image", error))?;
        let bitmap = decoder
            .GetSoftwareBitmapAsync()
            .and_then(|operation| operation.join())
            .map_err(|error| context_error("could not read the decoded image", error))?;

        let engine = create_engine(language)?;
        let result = engine
            .RecognizeAsync(&bitmap)
            .and_then(|operation| operation.join())
            .map_err(|error| context_error("Windows OCR failed", error))?;

        let lines = result
            .Lines()
            .map_err(|error| context_error("could not read OCR lines", error))?;

        let mut output = String::new();
        for line in &lines {
            let text = line
                .Text()
                .map_err(|error| context_error("could not read an OCR line", error))?;
            let text = text.to_string();
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                output.push_str(trimmed);
                output.push('\n');
            }
        }

        Ok(output.trim_end_matches('\n').to_string())
    }

    /// Prefer the requested language, then the user's installed languages, then en-US.
    fn create_engine(language: Option<&str>) -> Result<OcrEngine, String> {
        if let Some(language) = language {
            if let Ok(language) = Language::CreateLanguage(&HSTRING::from(language)) {
                if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&language) {
                    return Ok(engine);
                }
            }
        }
        if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
            return Ok(engine);
        }
        let language = Language::CreateLanguage(&HSTRING::from("en-US"))
            .map_err(|error| context_error("no OCR language pack is available", error))?;
        OcrEngine::TryCreateFromLanguage(&language)
            .map_err(|error| context_error("could not create the en-US OCR engine", error))
    }
}

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_base64_returns_error() {
        assert!(ocr_image_png_blocking(String::new(), None).is_err());
        assert!(ocr_image_png_blocking("   \n\t ".to_string(), None).is_err());
    }

    #[test]
    fn malformed_data_url_returns_error() {
        assert!(ocr_image_png_blocking("data:image/png;base64".to_string(), None).is_err());
        assert!(ocr_image_png_blocking("data:image/png,abc".to_string(), None).is_err());
    }

    #[test]
    fn invalid_base64_returns_error() {
        // Invalid alphabet; decoding fails before any platform OCR runs.
        let error = ocr_image_png_blocking("!!!not-valid-base64!!!".to_string(), None).unwrap_err();
        assert!(error.contains("base64"), "unexpected error: {error}");
    }

    #[test]
    fn path_traversal_is_rejected() {
        for relative in [
            "",
            "   ",
            "../secrets.png",
            "photos/../../secrets.png",
            "photos/../../",
            "/etc/passwd",
        ] {
            assert!(
                resolve_case_relative_path("/tmp/case", relative).is_err(),
                "expected {relative:?} to be rejected"
            );
        }
    }

    #[test]
    fn empty_folder_is_rejected() {
        assert!(resolve_case_relative_path("", "photo.png").is_err());
        assert!(resolve_case_relative_path("   ", "photo.png").is_err());
    }

    #[test]
    fn ordinary_relative_paths_are_accepted() {
        let resolved =
            resolve_case_relative_path("/tmp/case", "exhibits/photo 1.png").expect("valid path");
        assert_eq!(resolved, Path::new("/tmp/case/exhibits/photo 1.png"));
        // `./` components are harmless and normalized away.
        let resolved = resolve_case_relative_path("/tmp/case", "./photo.png").expect("valid path");
        assert_eq!(resolved, Path::new("/tmp/case/photo.png"));
    }

    #[test]
    fn data_url_prefix_is_stripped() {
        assert_eq!(
            strip_data_url_prefix("data:image/png;base64,AAAA").expect("valid data url"),
            "AAAA"
        );
        assert_eq!(strip_data_url_prefix("AAAA").expect("bare base64"), "AAAA");
    }
}
