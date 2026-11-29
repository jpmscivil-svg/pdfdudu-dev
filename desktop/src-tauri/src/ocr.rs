// OCR with Windows' own offline text recognition (Windows.Media.Ocr), in the languages installed in Windows.
// Returns the same JSON as the Android app: {"lines":[{"t":text,"k":block,"b":[left,top,right,bottom]}]}
// in pixels of the image it was given.

#[cfg(windows)]
pub fn run(jpg: &[u8]) -> Result<String, String> {
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
    unsafe { let _ = RoInitialize(RO_INIT_MULTITHREADED); }
    recognise(jpg)
}

#[cfg(windows)]
fn recognise(jpg: &[u8]) -> Result<String, String> {
    use windows::Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapInterpolationMode, BitmapPixelFormat, BitmapTransform,
        ColorManagementMode, ExifOrientationMode,
    };
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

    let w = |e: windows::core::Error| format!("ocr {:#x}", e.code().0);
    let engine = OcrEngine::TryCreateFromUserProfileLanguages().map_err(|_| "unavailable".to_string())?;

    let stream = InMemoryRandomAccessStream::new().map_err(w)?;
    let writer = DataWriter::CreateDataWriter(&stream).map_err(w)?;
    writer.WriteBytes(jpg).map_err(w)?;
    writer.StoreAsync().map_err(w)?.get().map_err(w)?;
    writer.FlushAsync().map_err(w)?.get().map_err(w)?;
    writer.DetachStream().map_err(w)?;
    stream.Seek(0).map_err(w)?;

    let image = |_| "image".to_string();
    let dec = BitmapDecoder::CreateAsync(&stream).map_err(image)?.get().map_err(image)?;
    let (pw, ph) = (dec.PixelWidth().map_err(w)?, dec.PixelHeight().map_err(w)?);
    if pw == 0 || ph == 0 { return Err("image".into()); }
    // Windows OCR has a maximum image side; larger pages are scaled down and the boxes scaled back up
    let max = OcrEngine::MaxImageDimension().map_err(w)?.max(1);
    let scale = if pw.max(ph) > max { max as f64 / pw.max(ph) as f64 } else { 1.0 };
    let t = BitmapTransform::new().map_err(w)?;
    if scale < 1.0 {
        t.SetScaledWidth(((pw as f64 * scale).floor() as u32).max(1)).map_err(w)?;
        t.SetScaledHeight(((ph as f64 * scale).floor() as u32).max(1)).map_err(w)?;
        t.SetInterpolationMode(BitmapInterpolationMode::Fant).map_err(w)?;
    }
    let bmp = dec.GetSoftwareBitmapTransformedAsync(BitmapPixelFormat::Bgra8, BitmapAlphaMode::Premultiplied, &t,
        ExifOrientationMode::IgnoreExifOrientation, ColorManagementMode::DoNotColorManage).map_err(w)?.get().map_err(w)?;

    let res = engine.RecognizeAsync(&bmp).map_err(w)?.get().map_err(w)?;
    let inv = 1.0 / scale;
    let mut lines = Vec::new();
    for line in res.Lines().map_err(w)? {
        let text = line.Text().map_err(w)?.to_string_lossy();
        let (mut l, mut t, mut r, mut b) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for word in line.Words().map_err(w)? {
            let rc = word.BoundingRect().map_err(w)?;
            l = l.min(rc.X as f64); t = t.min(rc.Y as f64);
            r = r.max((rc.X + rc.Width) as f64); b = b.max((rc.Y + rc.Height) as f64);
        }
        if text.trim().is_empty() || l > r || t > b { continue; }
        lines.push((text, [l * inv, t * inv, r * inv, b * inv]));
    }
    Ok(to_json(&lines))
}

/// Windows gives lines but not paragraphs: a new block starts after a vertical gap of more than
/// 0.8 line heights, so the exported text keeps its paragraphs.
fn to_json(lines: &[(String, [f64; 4])]) -> String {
    let mut out = Vec::new();
    let mut k = 0;
    for (i, (text, b)) in lines.iter().enumerate() {
        if i > 0 {
            let p = &lines[i - 1].1;
            let h = (p[3] - p[1]).max(1.0);
            if b[1] - p[3] > 0.8 * h || b[3] < p[1] { k += 1; }
        }
        out.push(serde_json::json!({ "t": text, "k": k, "b": b.map(|v| v.round() as i64) }));
    }
    serde_json::json!({ "lines": out }).to_string()
}

#[cfg(not(windows))]
pub fn run(_jpg: &[u8]) -> Result<String, String> {
    Err("unavailable".into())
}

#[cfg(test)]
mod tests {
    use super::to_json;
    #[test]
    fn paragraphs_split_on_gaps() {
        let l = |t: &str, y: f64| (t.to_string(), [10.0, y, 200.0, y + 20.0]);
        let j: serde_json::Value = serde_json::from_str(&to_json(&[l("a", 0.0), l("b", 25.0), l("c", 80.0)])).unwrap();
        let ks: Vec<i64> = j["lines"].as_array().unwrap().iter().map(|x| x["k"].as_i64().unwrap()).collect();
        assert_eq!(ks, vec![0, 0, 1]);
        assert_eq!(j["lines"][2]["b"], serde_json::json!([10, 80, 200, 100]));
    }
}
