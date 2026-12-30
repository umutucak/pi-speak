// tasr — transcribe 16 kHz mono f32le PCM from stdin with tinyasr.
// Streams JSON events to stdout as audio arrives; on stdin EOF runs the
// full-context second pass and emits the final text.
//
// usage: tasr [model.tzf] [vad.onnx] [lang]
//   defaults: ~/.cache/tinyasr/en.tzf, ~/.cache/tinyasr/silero_vad.onnx, "en"
// env: SPEAK_CONTEXT — ";"-separated phrases to bias recognition toward (vocabulary boosting).
//
// stdout protocol, one JSON object per line:
//   {"type":"partial","text":"..."}   live open-sentence words (replaces previous partial)
//   {"type":"eou","at":3.1,"p":0.93}  end-of-turn head at a pause (p: P(speaker finished))
//   {"type":"final","text":"..."}     complete text after the second pass
// Diagnostics (load/decode time) go to stderr.
use std::io::{Read, Write};
use std::time::Instant;

use tinyasr::{Event, Models, Options, Session, Word, DEFAULT_CONTEXT_SCORE, SAMPLE_RATE};

fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn emit(line: &str) {
    println!("{line}");
    let _ = std::io::stdout().flush();
}

fn join<'a>(ws: impl Iterator<Item = &'a tinyasr::Word>) -> String {
    ws.map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ")
}

fn emit_event(ev: &Event, t: f32, speech_end: f32) {
    match ev {
        Event::Partial { open, tail } => emit(&format!(
            "{{\"type\":\"partial\",\"text\":\"{}\",\"t\":{t:.2},\"end\":{speech_end:.2}}}",
            esc(&join(open.iter().chain(tail)))
        )),
        Event::Eou { at, p } => emit(&format!("{{\"type\":\"eou\",\"at\":{at:.2},\"p\":{p:.3},\"t\":{t:.2}}}")),
        Event::Commit(ws) => emit(&format!(
            "{{\"type\":\"commit\",\"text\":\"{}\",\"t\":{t:.2},\"end\":{speech_end:.2}}}",
            esc(&join(ws.iter()))
        )),
        Event::Replace(ws) => emit(&format!(
            "{{\"type\":\"replace\",\"text\":\"{}\",\"t\":{t:.2},\"end\":{speech_end:.2}}}",
            esc(&join(ws.iter()))
        )),
    }
}

fn main() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let home = std::env::var("HOME").unwrap_or_default();
    let asr_path = args.next().unwrap_or_else(|| format!("{home}/.cache/tinyasr/en.tzf"));
    let vad_path = args.next().unwrap_or_else(|| format!("{home}/.cache/tinyasr/silero_vad.onnx"));
    let lang = args.next().unwrap_or_else(|| "en".into());

    let t_load = Instant::now();
    let mut models = Models::load_file(&asr_path, &vad_path).map_err(|e| e.to_string())?;
    models.set_threads(4); // fastest-cluster count; more measured no gain on desktop CPUs
    eprintln!("load: {:.2}s", t_load.elapsed().as_secs_f32());

    let mut session = Session::new(&models, &lang, Options::default())?;
    if let Ok(ctx) = std::env::var("SPEAK_CONTEXT") {
        let phrases: Vec<&str> = ctx.split(';').map(str::trim).filter(|p| !p.is_empty()).collect();
        if !phrases.is_empty() {
            session.set_context_phrases(&phrases, DEFAULT_CONTEXT_SCORE);
        }
    }

    let chunk = models.chunk_ms() as usize * SAMPLE_RATE as usize / 1000;
    let t_decode = Instant::now();
    let mut words: Vec<tinyasr::Word> = Vec::new();
    let mut received: usize = 0; // samples read from stdin (audio position)
    let mut speech_end: f32 = 0.0; // audio time of the newest word seen
    let mut last_tick: f32 = -1.0;
    let pos = |received: usize| received as f32 / SAMPLE_RATE as f32;

    let mut pending: Vec<u8> = Vec::new();
    let mut samples: Vec<f32> = Vec::new();
    let mut buf = [0u8; 4 * 4800]; // 300 ms reads
    loop {
        let n = std::io::stdin().read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        pending.extend_from_slice(&buf[..n]);
        let complete = pending.len() - pending.len() % 4;
        samples.extend(pending[..complete].chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())));
        pending.drain(..complete);
        while samples.len() >= chunk {
            received += chunk;
            for ev in session.push(&samples[..chunk]) {
                let all = match &ev {
                    Event::Partial { open, tail } => Some(Box::new(open.iter().chain(tail)) as Box<dyn Iterator<Item = &Word>>),
                    Event::Commit(ws) | Event::Replace(ws) => Some(Box::new(ws.iter()) as Box<dyn Iterator<Item = &Word>>),
                    Event::Eou { .. } => None,
                };
                if let Some(all) = all {
                    for w in all {
                        speech_end = speech_end.max(w.end);
                    }
                }
                if let Event::Commit(ws) | Event::Replace(ws) = &ev {
                    words.extend(ws.clone()); // final text: committed words only
                }
                emit_event(&ev, pos(received), speech_end);
            }
            samples.drain(..chunk);
        }
        // Silence ticks: let the host measure audio-time silence while no words arrive.
        if pos(received) - last_tick >= 0.5 {
            last_tick = pos(received);
            emit(&format!("{{\"type\":\"tick\",\"t\":{:.2},\"end\":{speech_end:.2}}}", pos(received)));
        }
    }

    for ev in session.finish() {
        if let Event::Commit(ws) | Event::Replace(ws) = &ev {
            words.extend(ws.clone());
        }
    }
    eprintln!("decode: {:.3}s", t_decode.elapsed().as_secs_f32());

    emit(&format!("{{\"type\":\"final\",\"text\":\"{}\"}}", esc(&join(words.iter()))));
    Ok(())
}
